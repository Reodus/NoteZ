import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export async function checkAudit({ evaluate, until, vault, scratch }) {
  const ui = (code) => evaluate(`(async()=>{const {s,ipc}=window.test;${code}})()`);
  const originalTabs = await ui('return [...s.state.tabs];');
  const original = 'Original %%private%%\n';
  const file = 'Audit-export-source.md';
  writeFileSync(path.join(vault, file), original);
  assert.equal(await ui(`
    try { await ipc.exportMarkdown(${JSON.stringify(file)}, "Different", [], ${JSON.stringify(path.join(vault, '.', file))}); return false; }
    catch (e) { return String(e).includes("original note"); }`), true, 'A1 export refuses the source');
  assert.equal(readFileSync(path.join(vault, file), 'utf8'), original, 'A1 leaves original bytes unchanged');

  const delayed = 'Audit-delayed.md';
  writeFileSync(path.join(vault, delayed), 'First block\n\nSecond block\n');
  assert.equal(await ui(`
    const {ensureBlockId}=await import('/src/core/blocks.ts');
    const path=${JSON.stringify(delayed)};
    await s.openNote(path);
    const view=s.editorView(), invoke=ipc.blockId;
    let release;
    const gate=new Promise(resolve=>release=resolve);
    ipc.blockId=async (...args)=>{await gate;return invoke(...args);};
    try {
      const link=ensureBlockId(path,1,'auditid');
      view.dispatch({changes:{from:view.state.doc.length,insert:'Fresh edit\\n'}});
      release();
      await link;
      return view.state.doc.toString().includes('First block ^auditid') && view.state.doc.toString().includes('Fresh edit');
    } finally {ipc.blockId=invoke;}
  `), true, 'A3 delayed block ID preserves a newer edit outside the block');

  assert.equal(await ui(`
    const {clipboard}=await import('/src/editor/contextmenu.ts');
    const read=navigator.clipboard.readText;
    let release;
    Object.defineProperty(navigator.clipboard,'readText',{configurable:true,value:()=>new Promise(resolve=>release=resolve)});
    try {
      const paste=clipboard(s.editorView(),'plain');
      await s.openNote('Other.md');
      const before=s.editorView().state.doc.toString();
      release('Wrong tab marker');
      await paste;
      return s.editorView().state.doc.toString()===before;
    } finally { Object.defineProperty(navigator.clipboard,'readText',{configurable:true,value:read}); }
  `), true, 'A4 delayed clipboard cannot write into another tab');

  mkdirSync(path.join(vault, 'moves'));
  mkdirSync(path.join(vault, 'destination'));
  writeFileSync(path.join(vault, 'moves', 'note.md'), '[peer](./peer.md)\n');
  writeFileSync(path.join(vault, 'moves', 'peer.md'), 'Original peer\n');
  await ui(`await s.refreshTree(); await s.openNote('moves/note.md'); await s.moveEntry('moves/note.md','destination');`);
  assert.equal(await ui('return s.state.active;'), 'destination/note.md', 'A8 moves active tab and buffer');
  assert.equal(readFileSync(path.join(vault, 'destination', 'note.md'), 'utf8'), '[peer](../moves/peer.md)\n', 'A7 rebases outgoing relative link');

  const draftFile = 'Audit-draft.base';
  writeFileSync(path.join(vault, draftFile), 'views: []\n');
  assert.deepEqual(await ui(`
    const {baseDraftKey,baseDrafts,readBaseDraft,editBaseDraft,saveBaseDraft,revertBaseDraft}=await import('/src/core/baseDrafts.ts');
    const path=${JSON.stringify(draftFile)}, vault=s.root(), key=baseDraftKey(vault,path);
    await readBaseDraft(vault,path);
    editBaseDraft(key,'draft');
    const write=ipc.writeIfUnchanged;
    try {
      ipc.writeIfUnchanged=async()=>{throw Error('injected database save failure');};
      try { await saveBaseDraft(vault,path,'draft'); } catch {}
    } finally { ipc.writeIfUnchanged=write; }
    await s.openNote('Other.md');
    const before=[baseDrafts[key].saved,baseDrafts[key].text];
    await ipc.write(path,'views: [{type: table}]');
    await readBaseDraft(vault,path);
    const result=[...before,baseDrafts[key].text,baseDrafts[key].conflict];
    revertBaseDraft(key);
    return result;
  `), ['views: []\n', 'draft', 'draft', true], 'A9 A26 database draft survives save failure and disk update');

  const readOnly = 'Audit-capture.md';
  writeFileSync(path.join(vault, readOnly), 'Before\n');
  assert.equal(await ui(`
    const {captureText}=await import('/src/plugins/daily.tsx');
    const path=${JSON.stringify(readOnly)}, previous=s.prefs.captureTarget;
    await s.refreshTree();
    await s.openNote(path);
    s.setPrefs('editorMode','read');
    s.setPrefs('captureTarget',path);
    try {
      await captureText('Read-only audit capture');
      await s.saveAll();
      return s.state.buffers[path].content.includes('Read-only audit capture');
    } finally {
      s.setPrefs('captureTarget',previous);
      s.setPrefs('editorMode','live');
    }
  `), true, 'A10 quick capture writes into read-only visible note');
  assert.match(readFileSync(path.join(vault, readOnly), 'utf8'), /Read-only audit capture/, 'A10 capture reached disk');

  await ui("s.setWorkspaceLayout('preview'); await s.openNote('Audit.md',{line:9});");
  await until(() => evaluate("window.test.s.editorView()?.state.doc.lineAt(window.test.s.editorView().state.selection.main.head).number===9"),
    'A16 line result navigates from preview-only layout');

  const names = ['file-without-extension', 'vault.with.dot'];
  writeFileSync(path.join(scratch, names[0]), '');
  mkdirSync(path.join(scratch, names[1]));
  assert.deepEqual(await ui(`
    const {inspectPath}=await import('/src/core/native.ts');
    return await Promise.all(${JSON.stringify(names.map((name) => path.join(scratch, name)))}.map(async p=>(await inspectPath(p)).directory));
  `), [false, true], 'A17 uses native path type');
  const sibling = `${vault}-sibling`;
  mkdirSync(sibling);
  assert.deepEqual(await ui(`
    const {inspectPath}=await import('/src/core/native.ts');
    return await Promise.all(${JSON.stringify([path.join(vault, 'destination'), sibling])}.map(async p=>(await inspectPath(p,s.root())).relative));
  `), ['destination', null], 'A31 native path containment respects folder boundaries');

  const fixtures = JSON.parse(readFileSync(new URL('../core/src/render/list_dir_cases.json', import.meta.url), 'utf8'));
  const fixturePaths = fixtures.map(([markdown], index) => {
    const file = `List-audit-${index}.md`;
    writeFileSync(path.join(vault, file), markdown);
    return file;
  });
  assert.deepEqual(await ui(`
    const {listLines}=await import('/src/editor/listLayout.ts');
    const actual=[];
    for (const file of ${JSON.stringify(fixturePaths)}) {
      await s.openNote(file);
      actual.push([...listLines(s.editorView().state).entries()].sort(([a],[b])=>a-b).filter(([,line])=>!line.continuation).map(([,line])=>line.direction));
    }
    return actual;
  `), fixtures.map(([, expected]) => expected), 'B1–B4 shared item direction contract');

  const note = 'Audit-Live.md';
  writeFileSync(path.join(vault, note), '# Read\n\n- English\n- فارسی\n\n==x== <u>under</u> x^2^\n\n> | A | B |\n> | --- | --- |\n> | x | y |\n');
  await ui(`await s.openNote(${JSON.stringify(note)}); s.setPrefs('editorMode','read');`);
  await until(() => evaluate("document.querySelector('.cm-nz-read .cm-nz-lp-mark')?.textContent==='x'"), 'B10 single-character highlight');
  assert.equal(await evaluate("document.querySelector('.cm-nz-read table tr')?.cells.length"), 2, 'B7 quoted table keeps exactly two columns');
  assert.equal(await evaluate("document.querySelector('.cm-nz-read .cm-nz-underline')?.textContent"), 'under', 'B10 renders underline');
  assert.equal(await ui(`
    const { inlineHtml }=await import('/src/editor/livepreview.ts');
    return inlineHtml(${JSON.stringify('`**x** %%y%%` _italic_ __bold__')});
  `), '<code>**x** %%y%%</code> <i>italic</i> <b>bold</b>', 'B8 code in a cell stays literal');
  assert.equal(await ui(`
    const {markdownRanges}=await import('/src/editor/markdownComments.ts');
    const {footnoteNumbers}=await import('/src/editor/footnotes.ts');
    const doc=s.editorView().state.doc.replace(0,s.editorView().state.doc.length,
      s.editorView().state.toText(${JSON.stringify('~~~txt\n%%\nshown in code\n%%\n~~~\n\n%% [^draft] %%\nText[^shown]\n\n[^shown]: Footnote')}));
    return markdownRanges(doc).comments.length===1 && footnoteNumbers(doc).get('shown')===1;
  `), true, 'B11 B12 code delimiters stay literal and hidden references do not count');

  await ui(`
    s.setPrefs('editorMode','source');
    const {setListDirection}=await import('/src/editor/listLayout.ts');
    const v=s.editorView(), from=v.state.doc.toString().indexOf('- English'), to=v.state.doc.toString().indexOf('فارسی')+5;
    v.dispatch({selection:{anchor:from,head:to}});
    setListDirection(v,'rtl');
    await s.saveAll();
  `);
  assert.match(readFileSync(path.join(vault, note), 'utf8'), /- <!--notez:list-dir=rtl--> English\n- <!--notez:list-dir=rtl--> فارسی/, 'Manual direction applies to both selected items');
  await ui(`s.setPrefs('editorMode','live'); await s.openNote('Audit.md');
    for (const tab of [...s.state.tabs]) if (!${JSON.stringify(originalTabs)}.includes(tab)) await s.closeTab(tab);`);
}
