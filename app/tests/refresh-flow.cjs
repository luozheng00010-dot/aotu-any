// 在隔离的 Electron 窗口和临时数据目录中验证顶部刷新按钮。
const {app, BrowserWindow, ipcMain} = require('electron');
const {ActionEditorService} = require('../src/action-editor-service.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(app.getPath('temp'), 'canvas-refresh-'));
app.setPath('userData', root);
app.disableHardwareAcceleration();
const store = new ActionEditorService({storageDir:path.join(root,'flows')});
const key = {platform:'抖音', category:'文胸'};
const waitBlock = seconds => ({action:'wait', params:{seconds:String(seconds)}});
app.whenReady().then(async () => {
  const handlers = {
    'list-shops':()=>store.listShops(), 'load-preferences':()=>store.loadPreferences(),
    'save-preferences':input=>store.savePreferences(input),
    'list-flows':()=>store.listFlows(), 'load-flow':n=>store.loadFlow(n),
    'load-template':s=>store.loadTemplate(s), 'save-template':s=>store.saveTemplate(s),
    'get-history':()=>[], status:()=>({pythonAvailable:true,workerAvailable:true})
  };
  ipcMain.handle('app:debug-port',()=>17532);
  for (const [k,v] of Object.entries(handlers)) ipcMain.handle('action-editor:'+k,(_,p)=>v(p));
  const win = new BrowserWindow({show:false,webPreferences:{preload:path.resolve(__dirname,'../preload.js'),offscreen:true,backgroundThrottling:false}});
  const js = s=>win.webContents.executeJavaScript(s);
  const wait = expr=>js(`new Promise((resolve,reject)=>{const end=Date.now()+3000;const check=()=>{
    if(${expr})resolve(true);else if(Date.now()>end)reject(Error(${JSON.stringify(expr)}));else setTimeout(check,20)};check()})`);
  const click = selector=>js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const refresh = async()=>{await click('#app-refresh-button');await wait('!workspaceBusy')};
  const tab = async name=>{await click(`[data-workspace="${name}"]`);await wait(`!workspaceBusy && ensureAeState().workspace==='${name}'`)};
  const values = ()=>js('ensureAeState().blocks.map(b=>b.params.seconds)');
  const save = blocks=>store.saveTemplate({...key,blocks,groups:[]});
  await save([waitBlock(1)]);
  await store.saveFlow('抖音文胸上架',{blocks:[waitBlock(8)]});
  await win.loadFile(path.resolve(__dirname,'../renderer/index.html'));
  await wait('ensureAeState().engine.pythonAvailable');
  await js(`ensureAeState().flowName='新草稿'`);
  await refresh();
  assert.equal(await js('ensureAeState().flowName'),'新草稿');
  await tab('抖音');
  const shop=await store.createShop({platform:'抖音',name:'店一'});
  await store.saveTemplate({...key,blocks:[waitBlock(2),waitBlock(3)],groups:[],shops:[shop],listingSheet:path.join(root,'test.xlsx')});
  await refresh();
  assert.deepEqual(await values(),['2','3']);
  assert.equal(await js('ensureAeState().shops[0].name'),'店一');
  assert.equal(await js('document.querySelector("#listing-sheet").value'),'test.xlsx');
  await js('ensureAeState().rerunFrom=1;ensureAeState().blocks[1].status="error"');
  await refresh();
  assert.equal(await js('ensureAeState().rerunFrom'),1);
  await js('ensureAeState().blocks[0].params.seconds="7"');
  await tab('天猫');await tab('抖音');
  await click('#app-refresh-button');await wait('document.querySelector("[data-cancel]")');
  await click('[data-cancel]');await wait('!workspaceBusy');
  assert.deepEqual(await values(),['7','3']);
  await click('#app-refresh-button');await wait('document.querySelector("[data-ok]")');
  await click('[data-ok]');await wait('!workspaceBusy');
  assert.deepEqual(await values(),['2','3']);
  assert.equal(await js('ensureAeState().rerunFrom'),null);
  await js('ensureAeState().blocks[0].params.seconds="5"');
  await click('[data-ae-save]');await wait('!workspaceBusy');
  await save([waitBlock(6)]);
  await js('ensureAeState().running=true');await refresh();
  assert.deepEqual(await values(),['5','3']);
  await js('ensureAeState().running=false');await refresh();
  assert.deepEqual(await values(),['6']);
  await save([{action:'unknown'}]);await refresh();
  assert.deepEqual(await values(),['6']);
  await tab('');assert.equal(await js('ensureAeState().flowName'),'新草稿');
  await js(`aeLoadFlowByName('抖音文胸上架')`);
  assert.deepEqual(await values(),['8']);
  await store.saveFlow('抖音文胸上架',{blocks:[waitBlock(9)]});await refresh();
  assert.deepEqual(await values(),['9']);
  await tab('抖音');assert.deepEqual(await values(),['6']);
  const second=await store.createShop({platform:'天猫',name:'店一'});
  const settings=async()=>{await click('#open-preferences');await wait('document.querySelector("#canvas-settings").open')};
  const savePrefs=async()=>{await click('[data-save-settings]');await wait('!document.querySelector("#canvas-settings").open')};
  const enter=value=>js(`(()=>{const i=document.querySelector('.pref-tags input');i.value=${JSON.stringify(value)};i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})()`);
  await settings();
  await js(`document.querySelectorAll('[data-shop-id]').forEach((e,i)=>e.value=['001','002'][i])`);
  await click('[aria-controls="size-mapping"]');
  await js(`document.querySelector('[aria-label="表格尺码"]').value='75'`);
  for(const v of ['75C','75D','75E']) await enter(v);
  assert.equal(await js(`document.querySelector('.pref-tags input').hidden`),true);
  await click('.pref-tags button');await enter('75B');
  await savePrefs();
  const expected={templates:[{shopId:shop.id,value:'001'},{shopId:second.id,value:'002'}],sizes:[{source:'75',targets:['75D','75E','75B']}]};
  assert.deepEqual(await store.loadPreferences(),expected);
  await assert.rejects(store.savePreferences({templates:[],sizes:[{source:'75',targets:['A','B','C','D']}]}),/3 个/);
  await settings();
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-shop-id]'),e=>e.value)`),['001','002']);
  await click('[aria-controls="size-mapping"]');
  assert.equal(await js(`document.querySelectorAll('.pref-tags button').length`),3);
  await click('[data-add-size]');await click('.pref-remove');await click('footer [data-dismiss]');
  assert.deepEqual(await store.loadPreferences(),expected);
  console.log('PASS settings: shop separation, tag limit, removal, persistence and cancel');
  console.log('PASS refresh: external changes, unsaved edits, save, reload, running, invalid data, named flows, cached drafts');
  app.quit();
}).catch(err=>{console.error(err);app.exit(1)});
