import { writeFileSync } from "node:fs";
import path from "node:path";
import assert from 'node:assert/strict';

export async function checkLiveNumbering({evaluate, until, rpc}) {
  const text = 'Intro\n\n7. فارسی\n   ادامهٔ فارسی\n   1. Nested English\n8. [ ] کار فارسی\n9. English\n10. فارسی\n\n12) پرانتز فارسی\n\n> 14. فهرست در نقل‌قول\n';
  await evaluate(`(async()=> {
    const {s,ipc}=window.test;
    s.setPrefs('editorMode','live');
    s.setWorkspaceLayout('editor');
    await ipc.write('LiveNumbering.md', ${JSON.stringify(text)});
    await s.openNote('LiveNumbering.md');
  })()`);
  await until(() => evaluate("document.querySelectorAll('.cm-nz-lp-number').length === 7"), 'numbered items');
  const measurements = await evaluate(`Array.from(document.querySelectorAll('.cm-nz-lp-number'), marker => {
    const number = marker.querySelector('.nz-list-number');
    const suffix = marker.querySelector('.nz-list-suffix');
    return {
      ordinal: number.textContent,
      punctuation: suffix.textContent,
      direction: marker.closest('.cm-line').dir,
      number: number.getBoundingClientRect().left,
      suffix: suffix.getBoundingClientRect().left
    };
  })`);
  console.log('Live numbering geometry:', JSON.stringify(measurements));
  assert.deepEqual(measurements.map(item => item.ordinal), ['7', '1', '8', '9', '10', '12', '14']);
  assert.deepEqual(measurements.map(item => item.direction), ['rtl', 'ltr', 'rtl', 'ltr', 'rtl', 'rtl', 'rtl']);
  assert.deepEqual(measurements.map(item => item.punctuation), ['.', '.', '.', '.', '.', ')', '.']);
  for (const item of measurements) assert.equal(item.suffix < item.number, item.direction === 'rtl');
  await evaluate("window.test.s.setPrefs('editorMode','source')");
  await until(() => evaluate("!document.querySelector('.cm-nz-live')"), 'Source shows the editable list markers');
  const source = await evaluate(`(() => {
    const rows=[...window.test.s.editorView().contentDOM.querySelectorAll('.cm-line')];
    return rows.flatMap(row => {
      const marker=/^[ >]*(\\d+)([.)]) /.exec(row.textContent);
      if (!marker) return [];
      const numberStart=marker[0].indexOf(marker[1]);
      const left = offset => {
        const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
        for (let node=walker.nextNode();node;node=walker.nextNode()) {
          if(offset>=node.length){offset-=node.length;continue;}
          const range=new Range();
          range.setStart(node,offset);
          range.setEnd(node,offset+1);
          return range.getBoundingClientRect().left;
        }
        throw Error('List marker character missing');
      };
      return [{ordinal:marker[1],punctuation:marker[2],direction:row.dir,
        number:left(numberStart),lastDigit:left(numberStart+marker[1].length-1),
        suffix:left(numberStart+marker[1].length)}];
    });
  })()`);
  console.log('Source numbering geometry:',JSON.stringify(source));
  assert.deepEqual(source.map(item=>item.ordinal), ['7','1','8','9','10','12','14']);
  assert.deepEqual(source.map(item=>item.punctuation), ['.','.','.','.','.',')','.']);
  assert.deepEqual(source.map(item=>item.direction), ['rtl','ltr','rtl','ltr','rtl','rtl','rtl']);
  for (const item of source) {
    assert.equal(item.suffix < item.number,item.direction==='rtl',`Source marker ${item.ordinal}${item.punctuation}`);
    assert.ok(item.lastDigit>=item.number,'multi-digit source numbers keep their left-to-right order');
  }
  assert.equal(await evaluate("window.test.s.editorView().state.doc.toString()"),text);
  const numberOffset=text.indexOf('10. فارسی');
  await evaluate(`(() => {
    const view=window.test.s.editorView();
    view.dispatch({selection:{anchor:${numberOffset},head:${numberOffset + 2}}});
    view.focus();
  })()`);
  await rpc('Input.insertText',{text:'42'});
  assert.equal(await evaluate("window.test.s.editorView().state.doc.toString()"),text.replace('10. فارسی','42. فارسی'));
  for (const type of ['keyDown','keyUp']) {
    await rpc('Input.dispatchKeyEvent',{type,key:'z',code:'KeyZ',windowsVirtualKeyCode:90,modifiers:process.platform==='darwin'?4:2});
  }
  assert.equal(await evaluate("window.test.s.editorView().state.doc.toString()"),text);
  await evaluate('window.test.s.saveAll()');
  assert.equal(await evaluate("window.test.ipc.read('LiveNumbering.md')"),text);
  await evaluate("window.test.s.setPrefs('editorMode','live')");
  await evaluate(`(async()=>{const {s}=window.test;await s.closeTab('LiveNumbering.md');s.setWorkspaceLayout('split');await s.openNote('Audit.md')})()`);
}

export async function checkLiveLayout({evaluate, until, rpc, scratch}) {
  const note = '# نمونهٔ رمزنگاری\n\n$$x^2$$\n\n::: {align=center}\n![نحوهٔ عملکرد رمزنگاری](live-layout.svg)\n:::\n\n## مدل ارتباطی\n\n1. پیام فارسی\n';
  await evaluate(`(async () => {
    const {s,ipc}=window.test;
    await ipc.write('live-layout.svg','<svg xmlns="http://www.w3.org/2000/svg" width="720" height="440"><rect width="720" height="440" rx="12" fill="#d3e6f5"/><rect width="720" height="87" rx="12" fill="#231e61"/><text x="360" y="55" fill="white" text-anchor="middle" font-size="27">How Encryption Works</text></svg>');
    await ipc.write('LiveLayout.md',${JSON.stringify(note)});
    s.setWorkspaceLayout('editor');
    s.setPrefs('editorMode','live');
    await s.openNote('LiveLayout.md');
  })()`);
  const viewport = await evaluate('({width:innerWidth,height:innerHeight})');
  for (const width of [1280, 900]) {
    await rpc('Emulation.setDeviceMetricsOverride', {width,height:850,deviceScaleFactor:1,mobile:false});
    await until(() => evaluate(`innerWidth===${width} && document.querySelector('.cm-nz-lp-image img')?.naturalWidth===720`), 'centered image is rendered');
    await evaluate(`(async () => {
      const view=window.test.s.editorView();
      view.dispatch({selection:{anchor:view.state.doc.line(7).to}});
      const trigger=document.querySelector('.nz-image-options, .cm-nz-img-bar');
      trigger.scrollIntoView({block:'center',inline:'nearest'});
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    })()`);
    const layout = await evaluate(`(async () => {
      const {t}=await import('/src/core/i18n.ts');
      const view=window.test.s.editorView();
      const image=document.querySelector('.cm-nz-lp-image img');
      const controls=document.querySelector('.nz-image-options, .cm-nz-img-bar');
      const imageBounds=image.getBoundingClientRect(), controlBounds=controls.getBoundingClientRect();
      const button=controls.matches('button') ? controls : controls.querySelector('button');
      const toolbarTitles=[...document.querySelectorAll('.toolbar button')].map(element=>element.title);
      const markupTitle=t('Show block markup (lines {from}–{to})',{from:42,to:42}).split('42')[0];
      return {
        belowImage:controlBounds.top>=imageBounds.bottom,
        buttonHeight:button.getBoundingClientRect().height,
        lineHeight:parseFloat(getComputedStyle(button).lineHeight),
        formattingChips:document.querySelectorAll('.cm-nz-lp-chip.div,.cm-nz-lp-chip.div-end').length,
        sourceButtons:toolbarTitles.filter(title=>title===t('Show Markdown source')||title===t('Show live preview')||title.startsWith(markupTitle)).length,
        centered:getComputedStyle(image.closest('.cm-line')).textAlign==='center',
        fenceHeights:[5,7].map(number=>view.lineBlockAt(view.state.doc.line(number).from).height),
      };
    })()`);
    console.log(`Live image layout at ${width}px:`,layout);
    assert.equal(layout.belowImage,true,'image actions stay below the image');
    assert.ok(layout.buttonHeight>=28 && layout.lineHeight>=16,'image menu trigger has a readable line height and hit area');
    assert.equal(layout.formattingChips,0,'valid formatting fences have no permanent controls in the document');
    assert.equal(layout.sourceButtons,0,'editing toolbar has no duplicate source switch');
    assert.equal(layout.centered,true,'the hidden markers still center the image');
    assert.deepEqual(layout.fenceHeights,[0,0],'neither fence leaves a highlighted empty row above or below the image');
    await evaluate(`(() => {
      const trigger=document.querySelector('.nz-image-options');
      trigger.focus({preventScroll:true});
      trigger.click();
    })()`);
    await until(() => evaluate("document.querySelector('.context-menu[role=menu]')===document.activeElement"), 'image options menu receives keyboard focus');
    const menu = await evaluate(`(async () => {
      const menu=document.activeElement;
      await Promise.all(menu.getAnimations().map(animation=>animation.finished));
      const box=menu.getBoundingClientRect();
      const anchor=document.querySelector('.nz-image-options').getBoundingClientRect();
      const image=document.querySelector('.cm-nz-lp-image img').getBoundingClientRect();
      const items=[...menu.querySelectorAll('[role=menuitem]')];
      const rows=items.map(item=>item.getBoundingClientRect());
      return {
        bounds:[box.x,box.y,anchor.x,anchor.y,image.bottom,innerWidth,innerHeight],
        visible:box.left>=0 && box.right<=innerWidth && box.top>=0 && box.bottom<=innerHeight,
        anchored:box.left<=anchor.right+1 && box.right>=anchor.left-1 && box.top>=image.bottom,
        separated:rows.every((row,index)=>row.height>=24 && (!index || row.top>=rows[index-1].bottom-1)),
      };
    })()`);
    const language=await evaluate('document.documentElement.lang');
    const screenshot=await rpc('Page.captureScreenshot',{format:'png'});
    writeFileSync(path.join(scratch,`image-layout-${language}-${width}.png`),Buffer.from(screenshot.data,'base64'));
    const {bounds, ...constraints}=menu;
    assert.deepEqual(constraints,{visible:true,anchored:true,separated:true},`image menu fits below the image, aligned with the trigger (${bounds})`);
    for (const type of ['keyDown','keyUp']) await rpc('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape'});
    await until(() => evaluate("!document.querySelector('.context-menu') && document.activeElement?.classList.contains('nz-image-options')"), 'Escape restores focus to image options');
  }
  await rpc('Emulation.setDeviceMetricsOverride', {...viewport,deviceScaleFactor:1,mobile:false});
  await until(() => evaluate(`innerWidth===${viewport.width} && innerHeight===${viewport.height}`), 'original viewport restored');
  await evaluate(`(async()=>{const {s}=window.test;await s.closeTab('LiveLayout.md');await s.openNote('Audit.md')})()`);
}

export async function checkLiveControls({evaluate, until, rpc, scratch}) {
  const viewport=await evaluate('({width:innerWidth,height:innerHeight})');
  await rpc('Emulation.setDeviceMetricsOverride',{width:1280,height:850,deviceScaleFactor:1,mobile:false});
  await until(() => evaluate('innerWidth===1280 && innerHeight===850'), 'full-width editor fixture');
  const source = 'Intro **bold** text and [label](https://example.org).\n\n::: {dir=rtl}\nفارسی\n\n::: {align=center}\nداخل\n:::\n\n:::\n\n![[pixel.png|80]]\n\n$$x^2$$\n\nInline $a+b$ remains editable.\n';
  const run = code => evaluate(`(async()=>{const {s,ipc}=window.test;${code}})()`);
  const content = () => run('return s.editorView().state.doc.toString()');
  const key = async (key, code, virtual, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {type, key, code, windowsVirtualKeyCode: virtual, modifiers});
    }
  };
  const mod = process.platform === 'darwin' ? 4 : 2;
  const click = async (selector, title) => run(`
    const {t}=await import('/src/core/i18n.ts');
    const button=[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.textContent===t(${JSON.stringify(title)}));
    if(!button) throw new Error("Missing test control");
    button.click();
  `);

  await run(`s.setWorkspaceLayout('editor');s.setPrefs('editorMode','live');await ipc.write('Visual.md',${JSON.stringify(source)});await s.openNote('Visual.md')`);
  await run(`const view=s.editorView();view.dispatch({selection:{anchor:${source.indexOf('bold') + 1}}});view.focus()`);
  assert.equal(await run("return s.editorView().contentDOM.textContent.includes('**bold**')"), false);
  await rpc('Input.insertText', {text: 'X'});
  assert.equal(await content(), source.replace('bold', 'bXold'));
  await key('z', 'KeyZ', 90, mod);
  assert.equal(await content(), source);

  const opening = source.indexOf(':::');
  const outerEnd = source.indexOf('\n:::\n\n![', opening) + 4;
  const nestedStart = source.indexOf('::: {align=');
  const nestedEnd = source.indexOf('\n:::', nestedStart) + 4;
  await run(`const view=s.editorView();view.dispatch({changes:{from:${opening + 1},to:${opening + 2}}})`);
  assert.equal(await content(), source, 'one formatting marker is protected');
  await run(`s.editorView().dispatch({changes:{from:${nestedStart},to:${nestedEnd}}})`);
  assert.equal(await content(), source.slice(0, nestedStart) + source.slice(nestedEnd), 'the nested block can be removed atomically');
  await key('z', 'KeyZ', 90, mod);
  assert.equal(await content(), source);
  await run(`s.editorView().dispatch({changes:{from:${opening},to:${outerEnd}}})`);
  assert.equal(await content(), source.slice(0, opening) + source.slice(outerEnd), 'a whole formatted block can be deleted');
  await key('z', 'KeyZ', 90, mod);
  assert.equal(await content(), source);

  const imageAction = async title => {
    await run("document.querySelector('.nz-image-options').click()");
    await click('.context-menu [role=menuitem]', title);
  };
  await imageAction('Add caption');
  await rpc('Input.insertText', {text: 'لغو'});
  await key('Escape', 'Escape', 27);
  assert.equal(await content(), source, 'cancel preserves the wiki image');
  await imageAction('Add caption');
  await rpc('Input.insertText', {text: 'نمای تصویر'});
  await key('Enter', 'Enter', 13);
  const withCaption = source.replace('![[pixel.png|80]]', '![نمای تصویر|80](</pixel.png>)');
  await until(async () => await content() === withCaption, 'caption saves without changing asset or width');
  await run('s.editorView().focus()');
  await key('z', 'KeyZ', 90, mod);
  assert.equal(await content(), source);

  await imageAction('Show source');
  await until(() => run("return s.prefs.editorMode==='source' && s.editorView().state.doc.lineAt(s.editorView().state.selection.main.head).text.startsWith('![[pixel.png')"), 'open Source at the same image');
  await run("s.setPrefs('editorMode','live')");
  const formula = '.cm-nz-lp-math.display.nz-editable-formula';
  const composer = '.nz-formula-compose';
  const openFormula = async () => {
    const point = await run(`
      const target=document.querySelector(${JSON.stringify(formula)});
      target.scrollIntoView({block:'center'});
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const bounds=target.getBoundingClientRect();
      const x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2;
      const hit=document.elementFromPoint(x,y);
      return {x,y,hit:!!hit?.closest(${JSON.stringify(formula)}),element:hit?.outerHTML?.slice(0,250),bounds:bounds.toJSON()};
    `);
    const {x,y,hit}=point;
    if (!hit) {
      const failed=await rpc('Page.captureScreenshot',{format:'png'});
      writeFileSync(path.join(scratch,'formula-click-failure.png'),Buffer.from(failed.data,'base64'));
    }
    assert.ok(hit,`click reaches the formula: ${JSON.stringify(point)}`);
    for (const type of ['mousePressed','mouseReleased']) {
      await rpc('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
    }
    try {
      await until(() => run(`return document.activeElement===document.querySelector('${composer} textarea')`), 'clicking the formula focuses the inline draft', 4000);
    } catch (error) {
      console.log(await run(`const view=s.editorView(),target=document.querySelector('${formula}'); const pos=view.posAtDOM(target);
        return {pos,source:view.state.sliceDoc(pos,pos+12),editor:document.querySelector('${composer}')?.outerHTML,active:document.activeElement?.className,rect:target.getBoundingClientRect().toJSON()}`));
      throw error;
    }
  };
  await openFormula();
  assert.ok(await run(`
    const target=document.querySelector('${formula}');
    const editor=document.querySelector('${composer}');
    const anchor=target.getBoundingClientRect(), box=editor.getBoundingClientRect();
    const pane=s.editorView().scrollDOM.getBoundingClientRect();
    return !target.querySelector('button')&&!document.querySelector('dialog[open]')&&
      box.width<=400&&box.height<200&&box.left>=pane.left&&box.right<=pane.right&&
      Math.min(Math.abs(box.top-anchor.bottom),Math.abs(anchor.top-box.bottom))<=8;
  `), 'formula uses a compact editor beside the formula, without an overlay or a separate edit button');
  const language=await evaluate('document.documentElement.lang');
  const screenshot=await rpc('Page.captureScreenshot',{format:'png'});
  writeFileSync(path.join(scratch,`formula-composer-${language}.png`),Buffer.from(screenshot.data,'base64'));
  const setFormula = value => run(`
    const field=document.querySelector('${composer} textarea');
    field.value=${JSON.stringify(value)};
    field.dispatchEvent(new Event('input',{bubbles:true}));
  `);
  await setFormula(String.raw`\notarealcommand`);
  await until(() => run("return !!document.querySelector('.nz-composer-error')?.textContent"), 'invalid LaTeX has an inline diagnostic');
  assert.equal(await run("return document.querySelector('.nz-formula-compose button').disabled"),true);
  await setFormula('y^3');
  await until(() => run(`return document.querySelector('${formula} .katex-html')?.textContent==='y3'`), 'the edited formula previews in place');
  assert.equal(await content(),source,'previewing a draft does not edit the Markdown');
  await key('Escape','Escape',27);
  await until(() => run(`return !document.querySelector('${composer}')&&document.querySelector('${formula} .katex-html')?.textContent==='x2'`), 'Escape restores both the draft and the preview');
  await openFormula();
  await setFormula('y^3');
  await until(() => run("return !document.querySelector('.nz-formula-compose button').disabled"), 'valid formula is ready to save');
  await key('Enter','Enter',13);
  await until(async () => await content() === source.replace('$$x^2$$', () => '$$y^3$$'), 'formula edits its Markdown range');
  await run("document.querySelector('.cm-nz-lp-math:not(.display)').focus()");
  await key('Enter','Enter',13);
  await until(() => run("return document.activeElement===document.querySelector('.nz-formula-compose textarea')"), 'keyboard opens the inline formula');
  await key('Escape','Escape',27);
  await run("s.setPrefs('editorMode','read')");
  assert.equal(await run("return document.querySelectorAll('.nz-editable-formula,.nz-image-options').length"), 0, 'read only has no image or formula editing controls');
  assert.equal(await run("return document.querySelector('.cm-nz-lp-image img')?.tabIndex"), 0, 'read only keeps keyboard zoom');
  await run("s.setPrefs('editorMode','live')");
  const drafts = await run(`
    const {beginVisualEdit}=await import('/src/editor/live/editing.ts');
    const view=s.editorView();
    const from=view.state.doc.toString().indexOf('bold');
    const first=beginVisualEdit(view,{from,to:from+4});
    view.dispatch({changes:{from:0,insert:'Before. '}});
    const rebased=first.commit('updated');
    const changedFrom=from+'Before. '.length;
    const changed=beginVisualEdit(view,{from:changedFrom,to:changedFrom+7});
    view.dispatch({changes:{from:changedFrom,to:changedFrom+7,insert:'changed'}});
    const conflict=changed.commit('stale');
    const other=beginVisualEdit(view,{from:changedFrom,to:changedFrom+7});
    await s.openNote('Other.md');
    await s.openNote('Visual.md');
    const afterTabSwitch=other.commit('stale');
    return {rebased,conflict,afterTabSwitch,content:view.state.doc.toString()};
  `);
  assert.deepEqual(drafts, {
    rebased:true, conflict:false, afterTabSwitch:false,
    content:'Before. ' + source.replace('bold','changed').replace('$$x^2$$', () => '$$y^3$$'),
  });

  const chart = 'Chart heading\n\n```chart\ntype: bar\ntitle: Before\ncaption: Keep this\ndata:\n  One: 1\n```\n';
  await run(`await ipc.write('VisualChart.md',${JSON.stringify(chart)});await s.openNote('VisualChart.md')`);
  await click('.nz-live-block-tools button', 'Edit block');
  await until(() => run("return !!document.querySelector('.nz-technical-dialog select')"), 'chart fields open');
  await run(`
    const editor=document.querySelector('.nz-technical-dialog');
    editor.querySelector('label input').value='After';
    editor.querySelector('button[type=submit]').click();
  `);
  await until(async () => await content() === chart.replace('title: Before', 'title: After'), 'only the edited chart field changes');
  const equations = 'Equations\n\n$$\na=b\n$$\n\n```math\nx=y\n```\n';
  await run(`await ipc.write('VisualEquations.md',${JSON.stringify(equations)});await s.openNote('VisualEquations.md')`);
  await run("document.querySelector('.cm-nz-lp-mathblock.nz-editable-formula').click()");
  await until(() => run("return document.activeElement===document.querySelector('.nz-formula-compose textarea')"), 'multiline display formula editor');
  await setFormula('a=b\nc=d');
  await until(() => run("return !document.querySelector('.nz-formula-compose button').disabled"), 'multiline draft validated');
  await key('Enter','Enter',13);
  const multiline = equations.replace('a=b','a=b\nc=d');
  assert.equal(await content(),multiline,'display math keeps its multiline delimiters');

  await run("document.querySelector('.cm-nz-block-preview.nz-editable-formula').click()");
  await until(() => run("return document.activeElement===document.querySelector('.nz-formula-compose textarea')"), 'math fence uses the same small editor');
  await setFormula('x=z');
  await until(() => run("return !document.querySelector('.nz-formula-compose button').disabled"), 'math fence draft validated');
  await run("document.querySelector('.nz-formula-compose button').click()");
  const fenced = multiline.replace('x=y','x=z');
  assert.equal(await content(),fenced,'editing the math fence changes only its body');

  await run(`
    const {insertMath}=await import('/src/editor/format.ts');
    const view=s.editorView();
    view.dispatch({selection:{anchor:view.state.doc.length},scrollIntoView:true});
    insertMath(view,false);
  `);
  await until(() => run("return document.activeElement===document.querySelector('.nz-formula-compose textarea')"), 'inserting an inline formula opens a local draft');
  assert.equal(await content(),fenced,'opening the insertion draft does not insert placeholder markup');
  await setFormula('k+1');
  await until(() => run("return !document.querySelector('.nz-formula-compose button').disabled"), 'new formula draft validated');
  await key('Enter','Enter',13);
  assert.equal(await content(),fenced+'$k+1$');
  await run("await s.closeTab('VisualEquations.md');await s.closeTab('VisualChart.md');await s.closeTab('Visual.md');s.setPrefs('editorMode','live');s.setWorkspaceLayout('split');await s.openNote('Audit.md')");
  await rpc('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:1,mobile:false});
}
