use crate::{annotations, history, links, vault, AppState, Res};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) fn open_vault(state: &AppState, path: String, welcome: Option<String>) -> Res<Vec<vault::Entry>> {
    let root = PathBuf::from(path);
    if let Some(text) = welcome {
        create_welcome(&root, &text)?;
    }
    let tree = vault::tree(&root)?;
    *state.vault.lock().unwrap() = Some(root.clone());
    *state.index.lock().unwrap() = None;
    state.world.lock().unwrap().set_vault(Some(root.clone()));
    state.snippets.lock().unwrap().set_vault(Some(root));
    Ok(tree)
}

fn create_welcome(root: &Path, text: &str) -> Res<()> {
    let mut staged = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    staged.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())? {
        if entry.map_err(|e| e.to_string())?.path() != staged.path() {
            return Err("The folder is no longer empty.".into());
        }
    }
    staged.persist_noclobber(root.join("Welcome.md")).map_err(|e| e.to_string())?;
    Ok(())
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
    let writes: Vec<_> = plan.iter().map(|edit| (edit, destination(&edit.path))).collect();
    let mut result = apply_rename(&root, &from, &to, &writes, |note, text| {
        state.rewrite(&root, note, text, "before-link-update")
    })?;
    if result.path == to {
        history::rename(&root, &from, &to);
        annotations::rename(&root, &from, &to);
    }
    if let Err(e) = state.with_index(|i, r| {
        i.refresh(r, &from);
        i.refresh(r, &to);
        for (edit, new) in &writes {
            i.refresh(r, if result.path == to { new } else { &edit.path });
        }
    }) {
        let message = result.error.get_or_insert_with(String::new);
        message.push_str(&format!("\nCould not refresh the index: {e}"));
    }
    Ok(result)
}

fn apply_rename(root: &Path, from: &str, to: &str, writes: &[(&links::RenameEdit, String)],
    mut rewrite: impl FnMut(&str, &str) -> Res<()>) -> Res<RenameResult> {
    vault::rename(root, from, to)?;
    for (index, (edit, note)) in writes.iter().enumerate() {
        let (write, attempted) = match vault::read(root, note) {
            Ok(text) if text == edit.before => (rewrite(note, &edit.after), true),
            Ok(_) => (Err(format!("{note} changed while preparing link updates.")), false),
            Err(error) => (Err(format!("Could not read {note}: {error}")), false),
        };
        let Err(mut error) = write else { continue };
        let mut unrestored = Vec::new();
        if !attempted {
            unrestored.push((edit, note));
        }
        // The failing write may have reached disk. Restore only content this
        // transaction wrote, preserving changes made by another editor.
        for (edit, note) in writes[..index + usize::from(attempted)].iter().rev() {
            let restore = match vault::read(root, note) {
                Ok(text) if text == edit.before => Ok(()),
                Ok(text) if text == edit.after => vault::write(root, note, &edit.before),
                Ok(_) => Err("the file changed elsewhere".to_string()),
                Err(error) => Err(error),
            };
            if let Err(reason) = restore {
                error.push_str(&format!("\nCould not restore {note}: {reason}"));
                unrestored.push((edit, note));
            }
        }
        let path = match vault::rename(root, to, from) {
            Ok(()) => from,
            Err(reason) => {
                error.push_str(&format!("\nCould not restore the original path: {reason}"));
                to
            }
        };
        let changed = unrestored.into_iter().map(|(edit, note)| if path == from { edit.path.clone() } else { note.clone() }).collect();
        return Ok(RenameResult { path: path.into(), changed, error: Some(error) });
    }
    Ok(RenameResult { path: to.into(), changed: writes.iter().map(|(_, note)| note.clone()).collect(), error: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welcome_creation_keeps_nonempty_folders_and_previous_vault_intact() {
        let current = tempfile::tempdir().unwrap();
        let existing = tempfile::tempdir().unwrap();
        let state = AppState::new(None);
        let current_path = current.path().to_string_lossy().into_owned();
        let existing_path = existing.path().to_string_lossy().into_owned();
        open_vault(&state, current_path, Some("Welcome\n".into())).unwrap();
        assert_eq!(vault::read(current.path(), "Welcome.md").unwrap(), "Welcome\n");
        std::fs::write(existing.path().join(".existing"), "keep this").unwrap();
        assert!(open_vault(&state, existing_path.clone(), Some("Welcome\n".into())).is_err());
        assert_eq!(state.root().unwrap(), current.path());
        open_vault(&state, existing_path, None).unwrap();
        assert_eq!(state.root().unwrap(), existing.path());
        assert!(!existing.path().join("Welcome.md").exists());
        assert_eq!(std::fs::read_to_string(existing.path().join(".existing")).unwrap(), "keep this");
        assert_eq!(std::fs::read_dir(existing.path()).unwrap().count(), 1);
    }

    #[test]
    fn restores_original_path_and_bytes_when_a_rewrite_fails_after_write() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        vault::write(root, "source.md", "original\r\n").unwrap();
        vault::write(root, "ref.md", "[[source]]\r\n").unwrap();
        let edit = links::RenameEdit { path: "ref.md".into(), before: "[[source]]\r\n".into(), after: "[[moved]]\r\n".into() };
        let result = apply_rename(root, "source.md", "moved.md", &[(&edit, "ref.md".into())], |note, text| {
            vault::write(root, note, text)?;
            Err("injected failure after the write".into())
        }).unwrap();
        assert_eq!(result.path, "source.md");
        assert!(result.changed.is_empty());
        assert!(result.error.is_some());
        assert_eq!(vault::read(root, "source.md").unwrap(), "original\r\n");
        assert_eq!(vault::read(root, "ref.md").unwrap(), "[[source]]\r\n");
        assert!(!root.join("moved.md").exists());
    }

    #[test]
    fn reports_partial_rollback_and_keeps_external_edits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        vault::write(root, "source.md", "original").unwrap();
        vault::write(root, "ref.md", "[[source]]").unwrap();
        let edit = links::RenameEdit { path: "ref.md".into(), before: "[[source]]".into(), after: "[[moved]]".into() };
        let result = apply_rename(root, "source.md", "moved.md", &[(&edit, "ref.md".into())], |_, _| {
            vault::write(root, "source.md", "external replacement")?;
            vault::write(root, "ref.md", "external edit")?;
            Err("injected failure during rewrite".into())
        }).unwrap();
        assert_eq!(result.path, "moved.md");
        assert_eq!(result.changed, ["ref.md"]);
        assert!(result.error.unwrap().contains("Could not restore the original path"));
        assert_eq!(vault::read(root, "source.md").unwrap(), "external replacement");
        assert_eq!(vault::read(root, "moved.md").unwrap(), "original");
        assert_eq!(vault::read(root, "ref.md").unwrap(), "external edit");
    }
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
