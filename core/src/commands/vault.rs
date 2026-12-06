use crate::{annotations, history, links, vault, AppState, Res};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub(super) fn open_vault(state: &AppState, path: String) -> Res<Vec<vault::Entry>> {
    let root = PathBuf::from(path);
    let tree = vault::tree(&root)?;
    *state.vault.lock().unwrap() = Some(root.clone());
    *state.index.lock().unwrap() = None;
    state.world.lock().unwrap().set_vault(Some(root.clone()));
    state.snippets.lock().unwrap().set_vault(Some(root));
    Ok(tree)
}

pub(super) fn list_tree(state: &AppState) -> Res<Vec<vault::Entry>> {
    vault::tree(&state.root()?)
}

pub(super) fn list_notes(state: &AppState) -> Res<Vec<String>> {
    Ok(vault::all_notes(&state.root()?))
}

pub(super) fn read_note(state: &AppState, path: String) -> Res<String> {
    vault::read(&state.root()?, &path)
}

pub(super) fn write_note(state: &AppState, path: String, content: String, vault: Option<String>) -> Res<()> {
    let root = state.root()?;
    if vault.is_some_and(|path| Path::new(&path) != root) {
        return Err("the vault changed before the write could be saved".into());
    }
    if history::tracked(&path) {
        let old = vault::resolve(&root, &path).ok().and_then(|p| std::fs::read(p).ok());
        if let Err(e) = history::on_save(&root, &state.hist(), &path, old.as_deref(), content.as_bytes()) {
            eprintln!("history: {path}: {e}");
        }
    }
    vault::write(&root, &path, &content)?;
    state.with_index(|i, _| i.put(&path, &content))
}

pub(super) fn write_if_unchanged(state: &AppState, path: String, content: String, vault: String, expected: String) -> Res<()> {
    let root = state.root()?;
    if Path::new(&vault) != root || vault::read(&root, &path)? != expected {
        return Err("The file changed before this edit could be saved.".into());
    }
    write_note(state, path, content, Some(vault))
}

pub(super) fn create_note(state: &AppState, path: String) -> Res<()> {
    vault::create(&state.root()?, &path)?;
    state.with_index(|i, _| i.put(&path, ""))
}

pub(super) fn create_folder(state: &AppState, path: String) -> Res<()> {
    vault::create_dir(&state.root()?, &path)
}

/// Rename/move a note or folder; with `update_links`, rewrite the links that
/// point to it. Returns the (new) paths of the notes rewritten.
pub(super) fn duplicate_entry(state: &AppState, path: String) -> Res<String> {
    let to = vault::duplicate(&state.root()?, &path)?;
    state.with_index(|i, r| i.refresh(r, &to))?;
    Ok(to)
}

#[derive(Serialize)]
pub(super) struct RenameResult {
    path: String,
    changed: Vec<String>,
    error: Option<String>,
}

pub(super) fn rename_entry(state: &AppState, from: String, to: String, update_links: bool) -> Res<RenameResult> {
    let root = state.root()?;
    let plan = if update_links {
        state.with_index(|i, r| {
            // External files can already be in the tree while the watcher is
            // still waiting to batch its index update.
            i.refresh(r, &from);
            links::plan_rename(i, r, &from, &to)
        })?
    } else { vec![] };
    let destination = |note: &str| {
        if note == from { to.clone() }
        else if let Some(rest) = note.strip_prefix(&from).filter(|p| p.starts_with('/')) { format!("{to}{rest}") }
        else { note.to_string() }
    };
    let writes = plan.into_iter().map(|(note, text)| {
        let before = vault::read(&root, &note)?;
        Ok((note.clone(), destination(&note), before, text))
    }).collect::<Res<Vec<_>>>()?;
    vault::rename(&root, &from, &to)?;
    let mut changed = Vec::new();
    let mut error = None;
    for (_, note, _, text) in &writes {
        if let Err(e) = state.rewrite(&root, note, text, "before-link-update") {
            error = Some(e);
            break;
        }
        changed.push(note.clone());
    }
    let mut path = to.clone();
    if let Some(message) = &mut error {
        // Include the failing write: the disk write may have succeeded before
        // its index update failed.
        let mut unrestored = Vec::new();
        for (_, note, before, _) in writes.iter().take(changed.len() + 1).rev() {
            if let Err(e) = vault::write(&root, note, before) {
                unrestored.push(note.clone());
                message.push_str(&format!("\nCould not restore {note}: {e}"));
            }
        }
        changed = unrestored;
        match vault::rename(&root, &to, &from) {
            Ok(()) => {
                path = from.clone();
                for note in &mut changed {
                    if let Some((original, _, _, _)) = writes.iter().find(|(_, new, _, _)| new == note) {
                        *note = original.clone();
                    }
                }
            }
            Err(e) => message.push_str(&format!("\nCould not restore the original path: {e}")),
        }
    }
    if path == to {
        history::rename(&root, &from, &to);
        annotations::rename(&root, &from, &to);
    }
    if let Err(e) = state.with_index(|i, r| {
        i.refresh(r, &from);
        i.refresh(r, &to);
        for (old, new, _, _) in &writes {
            i.refresh(r, if path == to { new } else { old });
        }
    }) {
        let message = error.get_or_insert_with(String::new);
        message.push_str(&format!("\nCould not refresh the index: {e}"));
    }
    Ok(RenameResult { path, changed, error })
}

pub(super) fn delete_entry(state: &AppState, path: String) -> Res<()> {
    let root = state.root()?;
    state.keep(&root, &path, "deleted");
    vault::delete(&root, &path)?;
    state.with_index(|i, r| i.refresh(r, &path))
}

/// Files changed on disk outside the app (from the shell's watcher).
pub(super) fn index_update(state: &AppState, paths: Vec<String>) -> Res<()> {
    let cfg = state.hist();
    state.with_index(|i, r| {
        for p in &paths {
            // Changed or removed outside the app: keep the text we had.
            let p = p.trim_matches('/');
            let prefix = format!("{p}/");
            let olds: Vec<(String, String)> = i
                .paths()
                .filter(|k| *k == p || k.starts_with(&prefix))
                .filter_map(|k| i.text(k).map(|t| (k.clone(), t.to_string())))
                .collect();
            for (k, old) in olds {
                let disk = std::fs::read(r.join(&k)).ok();
                if disk.as_deref() != Some(old.as_bytes()) {
                    let reason = if disk.is_none() { "deleted" } else { "outside" };
                    if let Err(e) = history::record(r, &cfg, &k, old.as_bytes(), reason) {
                        eprintln!("history: {k}: {e}");
                    }
                }
            }
            i.refresh(r, p);
        }
    })
}

pub(super) fn import_attachment(state: &AppState, source: String, dir: Option<String>) -> Res<String> {
    vault::import_attachment(&state.root()?, Path::new(&source), dir.as_deref().unwrap_or("attachments"))
}

pub(super) fn save_attachment(state: &AppState, name: String, data: String, dir: Option<String>) -> Res<String> {
    let bytes = vault::base64_decode(&data)?;
    vault::save_attachment(&state.root()?, dir.as_deref().unwrap_or("attachments"), &name, &bytes)
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct PluginManifest {
    id: String,
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    author: String,
}

pub(super) fn list_plugins(state: &AppState) -> Res<Vec<PluginManifest>> {
    let dir = state.root()?.join(".notez/plugins");
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(vec![]) };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let manifest = e.path().join("manifest.json");
        if let Ok(text) = std::fs::read_to_string(&manifest) {
            match serde_json::from_str::<PluginManifest>(&text) {
                Ok(m) if m.id == e.file_name().to_string_lossy() => out.push(m),
                Ok(m) => eprintln!("plugin {}: folder name must equal id", m.id),
                Err(err) => eprintln!("plugin {}: {err}", manifest.display()),
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

pub(super) fn read_plugin(state: &AppState, id: String) -> Res<String> {
    vault::read(&state.root()?, &format!(".notez/plugins/{id}/main.js"))
}
