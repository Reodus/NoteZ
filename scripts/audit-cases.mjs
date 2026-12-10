import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

export async function checkAudit({ evaluate, rpc, until, vault, scratch }) {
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
    const {ensureBlockId}=await import('/src/core/blocks.ts');
    const view=s.editorView(), invoke=ipc.blockId, path=s.state.active;
    view.dispatch({changes:{from:0,to:view.state.doc.length,insert:'Original paragraph\\nContinuation\\n'}});
    let release;
    const gate=new Promise(resolve=>release=resolve);
    ipc.blockId=async (...args)=>{await gate;return invoke(...args);};
    try {
      const link=ensureBlockId(path,2,'staleblock');
      view.dispatch({changes:{from:0,to:8,insert:'Changed'}});
      release();
      try { await link; return false; } catch (error) {
        return String(error).includes('creating the block link') && view.state.doc.toString()==='Changed paragraph\\nContinuation\\n';
      }
    } finally {ipc.blockId=invoke;}
  `), true, 'A3 rejects a late patch when another line of the same block changed');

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

  assert.equal(await ui(`
    const {clipboard}=await import('/src/editor/contextmenu.ts');
    const write=navigator.clipboard.writeText, view=s.editorView(), path=s.state.active;
    const before=view.state.doc.toString();
    view.dispatch({selection:{anchor:0,head:5}});
    let release;
    Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:()=>new Promise(resolve=>release=resolve)});
    try {
      const cut=clipboard(view,'cut');
      await s.openNote('Audit.md'); await s.openNote(path);
      release(); await cut;
      return s.editorView().state.doc.toString()===before;
    } finally { Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:write}); }
  `), true, 'A4 returning to the original tab cannot revive a delayed cut');

  writeFileSync(path.join(vault, 'Audit-table-import.md'), 'Before\r\n\r\n| Audit | Other |\r\n| --- | --- |\r\n| original | neighbor |\r\n');
  await ui(`await s.openNote('Audit-table-import.md');`);
  await until(() => evaluate(`!!document.querySelector('.nz-cell[data-r="1"][data-c="0"]')`), 'A6 original table cell is available');
  assert.equal(await ui(`
    const write=ipc.saveAttachment;
    let release, started;
    const gate=new Promise(resolve=>release=resolve), received=new Promise(resolve=>started=resolve);
    ipc.saveAttachment=async(...args)=>{started(); await gate; return write(...args);};
    try {
      const cell=document.querySelector('.nz-cell[data-r="1"][data-c="0"]');
      const data=new DataTransfer();
      data.items.add(new File(['audit asset'],'audit-cell.txt',{type:'text/plain'}));
      cell.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      await received;
      await s.openNote('Other.md');
      const write=s.saveAll();
      release();
      await write;
      return !s.state.buffers['Other.md'].content.includes('audit-cell.txt');
    } finally {ipc.saveAttachment=write;}
  `), true, 'A6 delayed table attachment does not target the active replacement tab');
  const tableAfter = readFileSync(path.join(vault, 'Audit-table-import.md'), 'utf8');
  assert.match(tableAfter, /\| original \[audit-cell\.txt\]\([^\n]*\) \| neighbor \|\r\n/, 'A6 original cell receives the persisted attachment');
  assert.ok(!/(?<!\r)\n/.test(tableAfter), 'A6 table import preserves CRLF');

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

  await ui(`
    const {app}=await import('/src/core/app.ts');
    s.updateContent(s.state.active,'Latest dirty copy\\n');
    app.commands.run('file.duplicate');
  `);
  await until(() => ui(`return s.state.active!==${JSON.stringify(readOnly)} && s.state.active.startsWith('Audit-capture');`),
    'A12 opens a copy of the dirty note');
  const copied = await ui('return s.state.active;');
  assert.equal(readFileSync(path.join(vault, copied), 'utf8'), 'Latest dirty copy\n', 'A12 copies the newest bytes');

  await ui(`
    const {searchFor}=await import('/src/ui/SidebarPanes.tsx');
    window.test.originalSearch=ipc.search;
    window.test.originalSidebar=s.sidebarTab();
    ipc.search=(query)=>new Promise((resolve,reject)=>{window.test[query]={resolve,reject};});
    searchFor('auditOld');
  `);
  try {
    await until(() => evaluate('!!window.test.auditOld'), 'A15 starts the old search');
    await ui(`const {searchFor}=await import('/src/ui/SidebarPanes.tsx'); searchFor('auditNew');`);
    await until(() => evaluate('!!window.test.auditNew'), 'A15 starts the new search');
    await evaluate(`window.test.auditNew.resolve([{path:'Other.md',line:1,snippet:'Latest search result',marks:[]}])`);
    await until(() => evaluate(`document.querySelector('.search-hit')?.textContent.includes('Latest search result')`), 'A15 displays the newest result');
    await evaluate(`window.test.auditOld.reject(Error('Stale search error'))`);
    assert.equal(await evaluate(`document.querySelector('.search-hit')?.textContent.includes('Latest search result') && !document.querySelector('.search-meta .error-text')`), true, 'A15 stale error cannot replace current results');
  } finally {
    await ui(`const {searchFor}=await import('/src/ui/SidebarPanes.tsx');
      searchFor(''); ipc.search=window.test.originalSearch; s.setSidebarTab(window.test.originalSidebar);`);
  }

  await ui("s.setWorkspaceLayout('preview'); await s.openNote('Audit.md',{line:9});");
  await until(() => evaluate("window.test.s.editorView()?.state.doc.lineAt(window.test.s.editorView().state.selection.main.head).number===9"),
    'A16 line result navigates from preview-only layout');

  writeFileSync(path.join(vault, 'Audit-Page.md'), 'Page setup body.\n');
  await ui(`await s.openNote('Audit-Page.md'); s.setWorkspaceLayout('preview'); s.setDialog({kind:'page'});`);
  await until(() => evaluate(`!!document.querySelector('.page-setup select')&&!document.querySelector('.modal-foot button.primary').disabled`), 'A36 page setup is ready without an editor');
  await evaluate(`(()=>{const paper=document.querySelector('.page-setup select');paper.value='a5';paper.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('.modal-foot button.primary').click();})()`);
  await until(() => evaluate(`!document.querySelector('.page-setup')`), 'A36 page setup closes after saving');
  assert.match(readFileSync(path.join(vault, 'Audit-Page.md'), 'utf8'), /paper: a5/, 'A36 paper setting reaches disk from Preview only');
  await ui(`s.setPrefs('editorMode','read'); s.setDialog({kind:'page'});`);
  await until(() => evaluate(`!!document.querySelector('.page-setup select')&&document.querySelector('.modal-foot button.primary').disabled`), 'A36 note scope Apply is disabled in Read only');
  await ui(`s.setDialog(null); s.setPrefs('editorMode','live'); s.setWorkspaceLayout('editor');`);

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

  copyFileSync(path.join(vault, 'pixel.png'), path.join(vault, 'moves', 'pixel.png'));
  assert.deepEqual(await ui(`
    const {linkTo}=await import('/src/ui/fileMenu.tsx');
    const {resolveImage}=await import('/src/editor/previewAssets.ts');
    await s.refreshTree();
    const links=['pixel.png','moves/pixel.png'].map(linkTo);
    const resolved=await Promise.all(links.map(link=>resolveImage(link.slice(3,-2),'moves/peer.md')));
    return [...links,resolved[0]!==resolved[1] && resolved.every(Boolean)];
  `), ['![[/pixel.png]]','![[/moves/pixel.png]]',true], 'A23 duplicate attachment links resolve distinct root-relative paths');

  const image = path.join(vault, 'Audit-file-recovery.png');
  copyFileSync(path.join(vault, 'pixel.png'), image);
  await ui(`await s.refreshTree(); await s.openNote('Audit-file-recovery.png');`);
  const imageReady = () => evaluate(`document.querySelector('.fv-stage img')?.naturalWidth===1`);
  await until(imageReady, 'A19 attachment loads initially');
  unlinkSync(image);
  await until(() => evaluate(`!!document.querySelector('.file-view .pane-empty')`), 'A19 deleted attachment becomes missing');
  copyFileSync(path.join(vault, 'pixel.png'), image);
  await until(imageReady, 'A19 recreated attachment recovers without closing its tab');

  const pdf = 'Audit-jump.pdf';
  await ui(`
    await ipc.exportPdf('Audit.md',${JSON.stringify('# First page\n\n<!-- pagebreak -->\n\n# Second page\n')},[],${JSON.stringify(path.join(vault,pdf))});
    await ipc.write('.notez/annotations/Audit-jump.pdf.json',JSON.stringify({version:1,pdf:'Audit-jump.pdf',annotations:[
      {id:'audit-ann',page:2,kind:'note',color:'yellow',rects:[[.1,.2,.2,.3]],created:0,modified:0,comment:'Audit annotation'}
    ]}));
    await s.refreshTree();
    const {openLinkTarget}=await import('/src/editor/Editor.tsx');
    openLinkTarget('Audit-jump.pdf#page=2&annotation=audit-ann');
  `);
  await until(() => evaluate(`document.querySelector('.nz-pdf-page input')?.value==='2' && !window.test.s.pdfJump() && !!document.querySelector('.nz-ann.selected')`), 'A21 PDF opens at its annotation and consumes the jump');
  const revision = await ui(`window.test.auditPdfViewer=document.querySelector('.pdfViewer');return s.fileRev('Audit-file-recovery.png');`);
  unlinkSync(image);
  await until(() => ui(`return s.fileRev('Audit-file-recovery.png')>${revision};`), 'A20 background attachment revision changes');
  assert.equal(await evaluate(`document.querySelector('.pdfViewer')===window.test.auditPdfViewer && document.querySelector('.nz-pdf-page input')?.value==='2'`), true, 'A20 background attachment does not restart the foreground PDF');
  copyFileSync(path.join(vault, 'pixel.png'), image);
  const deleteKey = async () => {
    await rpc('Input.dispatchKeyEvent', {type:'keyDown', key:'Delete', code:'Delete', windowsVirtualKeyCode:46});
    await rpc('Input.dispatchKeyEvent', {type:'keyUp', key:'Delete', code:'Delete', windowsVirtualKeyCode:46});
  };
  await evaluate(`document.querySelector('.tab[title="Audit-jump.pdf"]').focus()`);
  await deleteKey();
  assert.equal(await evaluate(`!!document.querySelector('.nz-ann.selected')`), true, 'A13 Delete outside the PDF preserves its selected annotation');
  await evaluate(`document.querySelector('.nz-pdf-scroll').focus()`);
  await deleteKey();
  await until(() => evaluate(`!document.querySelector('.nz-ann')`), 'A13 Delete inside the PDF removes the selected annotation');

  writeFileSync(path.join(vault, 'Audit-click.md'), '[Link label](Other.md)\n');
  await ui(`await s.openNote('Audit-click.md'); s.setPrefs('editorMode','source');`);
  const point = await ui(`
    const v=s.editorView(), start=v.coordsAtPos(3,1), end=v.coordsAtPos(4,-1);
    return {x:(start.left+end.left)/2,y:(start.top+start.bottom)/2};
  `);
  const modifiers = process.platform === 'darwin' ? 4 : 2;
  await rpc('Input.dispatchMouseEvent',{ type:'mousePressed', ...point, button:'left', buttons:1, modifiers, clickCount:1 });
  await rpc('Input.dispatchMouseEvent',{ type:'mouseReleased', ...point, button:'left', modifiers, clickCount:1 });
  await until(() => ui(`return s.state.active==='Other.md';`), 'A22 Source Ctrl/Cmd-click opens the destination from the Markdown label');
  await ui(`s.setPrefs('editorMode','live');`);

  await ui(`
    await ipc.write('Audit-task.md','- [ ] Original audit task\\r\\n');
    await ipc.write('Audit-task-query.md',${JSON.stringify('# Tasks\n\n```query\ntype:task file:Audit-task.md\nview: lines\n```\n')});
    await s.refreshTree(); await s.openNote('Audit-task.md'); await s.openNote('Audit-task-query.md');
  `);
  await until(() => evaluate(`document.querySelector('.base-line-text')?.textContent==='Original audit task'`), 'A25 query shows the original task');
  await ui(`
    window.test.originalTaskWrite=ipc.writeIfUnchanged;
    ipc.writeIfUnchanged=async(...args)=>{
      await ipc.write('Audit-task.md','- [x] External audit task\\r\\n');
      return window.test.originalTaskWrite(...args);
    };
    document.querySelector('.base-line input').click();
  `);
  try {
    await until(() => evaluate(`document.querySelector('.base-line-text')?.textContent==='External audit task' && document.querySelector('.base-line input')?.checked`),
      'A25 a conflicting disk edit refreshes the query text and checkbox');
    assert.equal(readFileSync(path.join(vault, 'Audit-task.md'), 'utf8'), '- [x] External audit task\r\n', 'A25 preserves the external task bytes');
  } finally { await ui('ipc.writeIfUnchanged=window.test.originalTaskWrite;'); }
  await evaluate(`document.querySelector('.base-line input').click()`);
  await until(() => readFileSync(path.join(vault, 'Audit-task.md'), 'utf8') === '- [ ] External audit task\r\n', 'A25 a fresh click writes the intended task');

  await ui(`s.setDialog({kind:'help',doc:'GUIDE'});`);
  await until(() => evaluate(`!!document.querySelector('.help-doc #the-graph')`), 'A34 Help heading is ready');
  for (const [phrase, id] of [['or the graph button', 'the-graph'], ['macOS and the portable', 'updates'], ['macOS and the portable', 'updates']]) {
    await evaluate(`(()=>{
      document.querySelector('.help-doc').scrollTop=0;
      const input=document.querySelector('.help-nav input');
      input.value=${JSON.stringify(phrase)};
      input.dispatchEvent(new Event('input',{bubbles:true}));
      [...document.querySelectorAll('.help-hit')].find(item=>item.textContent.includes(${JSON.stringify(phrase)}))?.click();
    })()`);
    await until(() => evaluate(`(()=>{
      const body=document.querySelector('.help-doc'), heading=body.querySelector('#${id}');
      const offset=heading.getBoundingClientRect().top-body.getBoundingClientRect().top;
      return body.scrollTop>0 && offset>=-2 && offset<body.clientHeight;
    })()`), `A34 Help scrolls to ${id} even on a repeated result`);
  }
  await ui(`s.setDialog(null); await s.openNote('Audit.md');`);

  // Keep both embeds inside the editor viewport as the test vault grows.
  await ui(`
    await ipc.write('Audit-views.base',${JSON.stringify('views:\n  - {type: table, name: Alpha, limit: 3}\n  - {type: list, name: Beta, limit: 3}\n  - {type: cards, name: Gamma, limit: 3}\n')});
    await ipc.write('Audit-views.md',${JSON.stringify('# Views\n\n![[Audit-views.base#Alpha]]\n\n![[Audit-views.base#Beta]]\n')});
    await s.refreshTree(); await s.openNote('Audit-views.md');
  `);
  const activeViews = () => evaluate(`[...document.querySelectorAll('.cm-nz-embed .base-tabs button.active')].map(button=>button.textContent.trim())`);
  await until(async () => (await activeViews()).join(',')==='Alpha,Beta', 'A24 each embed respects its named initial view');
  await evaluate(`[...document.querySelectorAll('.cm-nz-embed .base-tabs button')].find(button=>button.textContent.trim()==='Gamma').click()`);
  await until(async () => (await activeViews()).join(',')==='Gamma,Beta', 'A24 changing an embed leaves its neighbor unchanged');

  const card = {id:'audit-card',path:'moves/peer.md',line:1,deck:'Audit',kind:'basic',
    front:'![Card picture](./pixel.png) [Card link](./peer.md)',back:'Audit answer',state:0,due:0,intervals:['1m','2m','3m','4m']};
  await ui(`
    window.test.srsCalls={grade:0,restore:0,queue:0};
    window.test.oldSrs={srsLoad:ipc.srsLoad,srsQueue:ipc.srsQueue,srsGrade:ipc.srsGrade,srsRestore:ipc.srsRestore};
    ipc.srsLoad=async()=>({});
    ipc.srsQueue=async()=>{
      if(++window.test.srsCalls.queue===2)throw Error('injected queue refresh failure');
      return [${JSON.stringify(card)}];
    };
    ipc.srsGrade=()=>{
      window.test.srsCalls.grade++;
      return new Promise(resolve=>window.test.completeAuditGrade=()=>resolve({state:2,due:1,reps:1,lapses:0}));
    };
    ipc.srsRestore=async()=>{if(++window.test.srsCalls.restore===1)throw Error('injected audit Undo failure');};
    s.setDialog({kind:'review',deck:null});
  `);
  try {
    await until(() => evaluate(`(()=>{const img=document.querySelector('.srs-face img');return img?.naturalWidth===1 && img.src.includes('/moves/pixel.png');})()`), 'A29 flashcard image uses the source note directory');
    assert.equal(await evaluate(`(()=>{
      const control=document.querySelector('.srs-show');control.focus();
      return ['Enter',' '].every(key=>control.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true})));
    })()`), true, 'A27 flashcard shortcuts do not capture keys from a focused control');
    await evaluate(`document.querySelector('.srs-show').click(); document.querySelectorAll('.srs-actions button')[2].click();
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'3',bubbles:true,cancelable:true}));
      window.test.completeAuditGrade();`);
    await until(() => evaluate(`!!document.querySelector('.srs-session-head button.icon:not([disabled])')`), 'A28 undo stays available after grade succeeds and reload fails');
    assert.equal(await evaluate('window.test.srsCalls.grade'), 1, 'A28 an in-flight grade can only be recorded once');
    assert.equal(await evaluate(`!!document.querySelector('.srs-card')`), false, 'A28 a failed refresh cannot grade the same displayed card again');
    const undo = `document.querySelector('.srs-session-head button.icon')`;
    await evaluate(`${undo}.click()`);
    await until(() => evaluate(`window.test.srsCalls.restore===1 && !${undo}.disabled`), 'A28 failed Undo can be retried');
    await evaluate(`${undo}.click()`);
    await until(() => evaluate(`window.test.srsCalls.restore===2 && !!document.querySelector('.srs-show')`), 'A28 successful retry restores the card');
    await evaluate(`document.querySelector('.srs-face a').click()`);
    await until(() => ui(`return s.state.active==='moves/peer.md';`), 'A29 flashcard link opens relative to the source note');
  } finally { await ui(`Object.assign(ipc,window.test.oldSrs); s.setDialog(null);`); }
  await ui(`await s.openNote('Audit.md');`);

  for (const rtl of [false,true]) {
    const [left, pivot, right] = ['left','pivot','right'].map(name=>`Audit-tab-${name}-${rtl}.md`);
    const visual = [left,pivot,right];
    await ui(`
      const tabs=${JSON.stringify(visual)};
      const original=[...s.state.tabs];
      for (const file of tabs) {await ipc.write(file,'Audit tab'); await s.openNote(file);}
      s.setState('tabs',${rtl} ? [...tabs.reverse(),...original] : [...original,...tabs]);
      const strip=document.querySelector('.tabs'); strip.style.direction=${JSON.stringify(rtl?'rtl':'ltr')};
      document.querySelector('.tab[title="${pivot}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:100}));
      const {t}=await import('/src/core/i18n.ts');
      [...document.querySelectorAll('.context-menu .menu-item')].find(item=>item.textContent.trim()===t('Close tabs to the right')).click();
    `);
    await until(() => ui(`return !s.state.tabs.includes(${JSON.stringify(right)});`), 'A32 closes the tab on the visual right');
    assert.equal(await ui(`return s.state.tabs.includes(${JSON.stringify(left)})&&s.state.tabs.includes(${JSON.stringify(pivot)});`), true, 'A32 preserves the pivot and visual left tabs');
    await ui(`document.querySelector('.tabs').style.removeProperty('direction'); await s.closeTab(${JSON.stringify(left)}); await s.closeTab(${JSON.stringify(pivot)});`);
  }

  await ui(`
    await ipc.write('Audit-Graph-Source.md','Graph source');
    await ipc.write('Audit-Graph-Target.md','Graph target');
    await s.refreshTree();
    window.test.auditGraphPrefs=s.prefs.graph;
    window.test.auditGraphRead=ipc.graphLinks;
    s.setPrefs('graph',{folders:false,links:true,tags:false});
    s.setGraphOpen(true);
  `);
  const graphSummary = () => evaluate(`document.querySelector('.graph-title small')?.textContent`);
  const graphCounts = async () => ((await graphSummary()) ?? '')
    .replace(/[۰-۹٠-٩]/g, digit => String('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'.indexOf(digit) % 10))
    .match(/\d+/g)?.map(Number) ?? [];
  try {
    await until(async () => (await graphCounts())[0]>0, 'A14 graph loads notes');
    const edges = (await graphCounts()).at(-1);
    await ui(`await ipc.write('Audit-Graph-Source.md','[[Audit-Graph-Target]]'); await s.refreshTree();`);
    await until(async () => (await graphCounts()).at(-1)===edges+1, 'A14 graph sees a new link without changing the note tree');
    const summary = await graphSummary();
    await ui(`ipc.graphLinks=async()=>{window.test.auditGraphFailure=true;throw Error('injected graph fetch failure');}; await s.refreshTree();`);
    await until(() => evaluate('window.test.auditGraphFailure'), 'A14 graph refresh failure is injected');
    await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
    assert.equal(await graphSummary(), summary, 'A14 an intermittent refresh failure preserves existing links');
  } finally { await ui(`ipc.graphLinks=window.test.auditGraphRead; s.setGraphOpen(false); s.setPrefs('graph',window.test.auditGraphPrefs);`); }

  await ui(`
    s.editorView().focus(); window.test.auditPreviousFocus=document.activeElement;
    s.setDialog({kind:'palette',mode:'commands'});
  `);
  await until(() => evaluate(`document.activeElement?.classList.contains('palette-input')`), 'A33 Command Palette initially owns focus');
  for (const modifiers of [0,8]) {
    await rpc('Input.dispatchKeyEvent', {type:'keyDown', key:'Tab', code:'Tab', modifiers});
    await rpc('Input.dispatchKeyEvent', {type:'keyUp', key:'Tab', code:'Tab', modifiers});
    assert.equal(await evaluate(`document.activeElement?.classList.contains('palette-input')`), true, 'A33 Tab cannot leave the Command Palette');
  }
  await rpc('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape'});
  await rpc('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape'});
  await until(() => evaluate(`!document.querySelector('.palette')&&document.activeElement===window.test.auditPreviousFocus`), 'A33 dismiss restores the original editor focus');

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

  writeFileSync(path.join(vault, 'Audit-markers.md'), '> [!NOTE]\n>\n> 7. English\n> 1. [ ] فارسی\n\n- Bullet\n- [x] Done\n');
  await ui(`await s.openNote('Audit-markers.md'); s.setPrefs('editorMode','read');`);
  const markerRows = `Array.from(document.querySelectorAll('.cm-nz-read .cm-nz-list-item'))`;
  await until(() => evaluate(`${markerRows}.length===4`), 'B5 B6 all list markers are rendered');
  assert.deepEqual(await evaluate(`${markerRows}.map(row=>[row.dir,row.querySelector('.nz-list-number')?.textContent??null,!!row.querySelector('input[type=checkbox]')])`),
    [['ltr','7',false], ['rtl','8',true], ['ltr',null,false], ['ltr',null,true]], 'B5 B6 item direction preserves ordinal and task marker semantics');
  assert.deepEqual(await evaluate(`${markerRows}.slice(0,2).map(row=>{
    const marker=row.querySelector('.cm-nz-lp-number').getBoundingClientRect();
    const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
    let node;
    while ((node=walker.nextNode())) {
      const offset=node.data.search(/English|فارسی/);
      if(offset<0)continue;
      const range=document.createRange();range.setStart(node,offset);range.setEnd(node,node.data.length);
      const body=range.getBoundingClientRect();
      const style=getComputedStyle(row);
      return row.dir==='rtl' ? marker.left>=body.right-1 && parseFloat(style.borderRightWidth)>0 : marker.right<=body.left+1 && parseFloat(style.borderLeftWidth)>0;
    }
    return false;
  })`), [true,true], 'B4 markers and callout borders appear at each item’s logical start');

  const note = 'Audit-Live.md';
  writeFileSync(path.join(vault, note), '# Read\n\n- English\n- فارسی\n\n==x== <u>under</u> x^2^\n\n> | A | B |\n> | --- | --- |\n> | x | y |\n');
  await ui(`await s.openNote(${JSON.stringify(note)}); s.setPrefs('editorMode','read');`);
  await until(() => evaluate("document.querySelector('.cm-nz-read .cm-nz-lp-mark')?.textContent==='x'"), 'B10 single-character highlight');
  assert.equal(await evaluate("document.querySelector('.cm-nz-read table tr')?.cells.length"), 2, 'B7 quoted table keeps exactly two columns');
  assert.equal(await evaluate("document.querySelector('.cm-nz-read .cm-nz-underline')?.textContent"), 'under', 'B10 renders underline');
  assert.equal(await ui(`
    const { inlineHtml }=await import('/src/editor/previewInlineHtml.ts');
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
  const portable = path.join(scratch, 'manual-direction.md');
  await ui(`await ipc.exportMarkdown(${JSON.stringify(note)},s.state.buffers[${JSON.stringify(note)}].content,[],${JSON.stringify(portable)});`);
  assert.match(readFileSync(portable, 'utf8'), /- <!--notez:list-dir=rtl--> English/, 'Portable Markdown retains manual direction');
  const longFrontmatter = '---\n' + '# Long metadata\n'.repeat(205) + 'title: Long frontmatter\n---  \n\nBody with a [span]{dir=rtl lang=fa align=center}.\n';
  writeFileSync(path.join(vault, 'Audit-properties.md'), longFrontmatter);
  await ui(`await s.openNote('Audit-properties.md'); s.setPrefs('editorMode','read');`);
  await until(() => evaluate(`document.querySelector('.cm-nz-read .cm-nz-lp-props')?.textContent.includes('Long frontmatter')`), 'B13 renders long frontmatter and its spaced closing delimiter');
  assert.deepEqual(await evaluate(`(()=>{const span=document.querySelector('.cm-nz-read .cm-nz-span[lang=fa]');return [span?.dir,span?.style.textAlign]})()`), ['rtl', 'center'], 'B9 preserves span direction, language and alignment');
  writeFileSync(path.join(vault, 'Audit-setext.md'), 'Setext heading\n==============\n\nBody x^2^ and H~2~O.\n');
  await ui(`await s.openNote('Audit-setext.md');`);
  await until(() => evaluate(`document.querySelector('.cm-nz-read .cm-nz-h1')?.textContent==='Setext heading'`), 'B10 renders Setext heading');
  assert.deepEqual(await evaluate(`['sup','sub'].map(k=>document.querySelector('.cm-nz-read .cm-nz-'+k)?.textContent)`), ['2', '2'], 'B10 displays super/subscripts with syntax hidden');

  mkdirSync(path.join(vault, 'embed-audit'));
  copyFileSync(path.join(vault, 'pixel.png'), path.join(vault, 'embed-audit', 'pixel.png'));
  writeFileSync(path.join(vault, 'Audit-embed.md'), '# Host\n\n![[embed-audit/Preview-image-origin]]\n');
  await ui(`await ipc.write('embed-audit/Preview-image-origin.md', '![Standard image](./pixel.png)\\n\\n![[pixel.png]]\\n');
    await s.refreshTree(); await s.openNote('Audit-embed.md');`);
  await until(() => evaluate(`(()=>{const images=[...document.querySelectorAll('.cm-nz-preview-body img')];return images.length===2&&images.every(img=>img.complete&&img.naturalWidth===1&&decodeURIComponent(img.src).includes('/embed-audit/pixel.png'));})()`), 'B14 embeds resolve both image syntaxes from the embedded note');

  writeFileSync(path.join(vault, 'Audit-diagram.md'), '# Before preview\n\n```audit-chart\nchart body\n```\n');
  await ui(`
    const {app}=await import('/src/core/app.ts');
    const old={inlinePreviews:s.prefs.inlinePreviews,themeMode:s.prefs.themeMode};
    const unregister=app.blocks.register({lang:'audit-chart',preview:async (_, {dark})=>'<svg data-audit-theme="'+(dark?'dark':'light')+'"></svg>'});
    window.test.cleanAuditChart=()=>{
      unregister(); s.setPrefs('inlinePreviews',old.inlinePreviews); s.setPrefs('themeMode',old.themeMode);
    };
    s.setPrefs('themeMode','light'); s.setPrefs('inlinePreviews',true); s.setPrefs('editorMode','source');
    await s.openNote('Audit-diagram.md');
  `);
  try {
    assert.equal(await evaluate(`!document.querySelector('.cm-nz-block-preview') && document.querySelector('.cm-content').textContent.includes('chart body')`), true, 'B15 Source shows fenced chart source');
    await ui(`s.setPrefs('editorMode','live');`);
    await until(() => evaluate(`!!document.querySelector('[data-audit-theme=light]')`), 'B16 chart renders with light theme');
    await ui(`s.setPrefs('themeMode','dark');`);
    await until(() => evaluate(`!!document.querySelector('[data-audit-theme=dark]')`), 'B16 chart rerenders with dark theme');
    await ui(`s.setPrefs('editorMode','read'); s.setPrefs('inlinePreviews',false);`);
    await until(() => evaluate(`!document.querySelector('.cm-nz-block-preview')`), 'B15 Read only respects Inline previews');
  } finally { await evaluate('window.test.cleanAuditChart()'); }

  await ui(`s.setPrefs('editorMode','live'); await s.openNote('Audit.md');
    for (const tab of [...s.state.tabs]) if (!${JSON.stringify(originalTabs)}.includes(tab)) await s.closeTab(tab);`);
}
