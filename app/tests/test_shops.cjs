// 用项目 Electron 运行。隐藏测试窗口只读渲染资源，所有流程及清单都使用临时目录。
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { ActionEditorService } = require('../src/action-editor-service.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-shop-test-'));
app.setPath('userData', root);
const storageDir = path.join(root, 'flows');
const service = new ActionEditorService({storageDir});

async function checkPicker(preview) {
  const el = selector => document.querySelector(selector);
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  async function waitFor(condition, name) {
    const end = performance.now() + 4000;
    while (!condition()) {
      check(performance.now() < end, name);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const button = () => el('[data-ae-shops]');
  const opened = () => el('#ae-shop-menu:popover-open') && !el('[data-shop-list]').inert;
  const count = () => document.querySelectorAll('[data-choice]:checked').length;
  const change = (sel, value) => {
    el(sel).value = value;
    el(sel).dispatchEvent(new Event('change'));
  };
  const open = async () => {
    button().click();
    await waitFor(opened, '打开菜单');
  };
  const add = async name => {
    el('.ae-shop-create input').value = name;
    el('.ae-shop-create').requestSubmit();
    await waitFor(opened, '创建店铺');
  };
  await waitFor(() => ensureAeState().appDebugPort !== undefined && ensureAeState().engine.pythonAvailable !== null, '初始化');
  check(!button() && !el('#listing-sheet'), '普通画布不显示平台设置');
  await aeLoadFlowByName('测试');
  check(!button(), '普通流程带旧平台信息时也不显示设置');
  await switchWorkspace('抖音','文胸');
  check(!button().disabled && !ensureAeState().shops.length && !el('#listing-sheet').value, '平台模板初始为空');
  await open();
  await add('抖音一店');
  await add('旗舰店');
  check(count() === 2, '创建后多选');
  await add(' 旗舰店 ');
  check(count() === 2 && el('.ae-shop-note.is-error'), '拒绝同平台重复');
  el('#ae-shop-menu').hidePopover();
  el('#assist-sample').click();
  check(!el('#assist-apply').disabled, '原店铺提案可预览');
  await open();
  el('[data-choice]').click();
  check(count() === 1, '单独取消');
  check(el('#assist-apply').disabled, '切换店铺后禁止套用旧建议');
  el('#assist-dismiss').click();
  el('[data-shop-all]').click();
  check(count() === 2, '全选');
  el('#ae-shop-menu').hidePopover();
  el('[data-sheet-pick]').click();
  await waitFor(()=>el('#listing-sheet').value==='上架数据.xlsx','选择本地工作簿');
  el('[data-sheet-clear]').click();
  check(!el('#listing-sheet').value,'清空文件路径');
  el('#listing-sheet').click();
  await waitFor(()=>el('#listing-sheet').value==='上架数据.xlsx','重新选择工作簿');
  el('[data-sheet-pick]').click();
  await new Promise(r=>setTimeout(r,40));
  check(el('#listing-sheet').value==='上架数据.xlsx','取消不清空路径');
  const oldButton = button();
  el('[data-ae-save]').click();
  await waitFor(() => !oldButton.isConnected, '保存流程');
  change('[data-ae-category]', '袜子');
  await waitFor(()=>ensureAeState().category==='袜子','切换类目');
  await open();
  check(document.querySelectorAll('[data-choice]').length===2 && !count() && !el('#listing-sheet').value,'同平台共享店铺清单，选择和路径按类目隔离');
  el('[data-shop-all]').click();
  el('#ae-shop-menu').hidePopover();
  await switchWorkspace('淘宝');
  await open();
  check(!el('[data-choice]') && !count(), '切换平台');
  await add('旗舰店');
  check(count() === 1, '跨平台同名');
  await switchWorkspace('抖音','文胸');
  await open();
  check(count() === 2 && el('#listing-sheet').value==='上架数据.xlsx', '加载后恢复多选与表格');
  if (preview) {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await window.electronShopPreview();
  }
  for (const confirm of [false, true]) {
    el('[data-remove="1"]').click();
    el(confirm ? '.ae-modal [data-ok]' : '.ae-modal [data-cancel]').click();
    await waitFor(opened, '删除后重新打开');
    check(count() === (confirm ? 1 : 2), '删除确认');
  }
  await add('旗舰店');
  await switchWorkspace('抖音','袜子');
  check(button().textContent === '抖音一店', '删除后重建不继承勾选');
  check(el('.standalone-shell').scrollWidth <= el('.standalone-shell').clientWidth, '工具栏越界');
  check(el('[data-sheet-clear]').getBoundingClientRect().right < el('#assist').getBoundingClientRect().left,'上架表格未被助手遮挡');
  return { width:innerWidth, toolbarHeight:el('.ae-toolbar').offsetHeight };
}

app.whenReady().then(async () => {
  await assert.rejects(service.createShop({platform:'',name:'测试店'}), /先选择平台/);
  await assert.rejects(service.createShop({platform:'抖音',name:' '}), /店铺名称/);
  fs.mkdirSync(storageDir, {recursive:true});
  fs.writeFileSync(path.join(storageDir, '测试.json'), JSON.stringify({name:'测试',category:'文胸',platform:'抖音',blocks:[]}));
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_req, done) => done({cancel:true}));
  ipcMain.handle('app:debug-port', () => null);
  let picks = 0;
  const sheet = path.join(root,'上架数据.xlsx');
  ipcMain.handle('action-editor:choose-path',(_e,p)=>{assert.equal(p.kind,'listing-sheet');return ++picks===3?'':sheet});
  const handlers = {status:()=>({pythonAvailable:true}), 'list-flows':()=>service.listFlows(),
    'get-history':()=>[], 'list-shops':()=>service.listShops(), 'create-shop':s=>service.createShop(s),
    'delete-shop':s=>service.deleteShop(s), 'save-flow':p=>service.saveFlow(p.name,p.flow),
    'load-flow':name=>service.loadFlow(name),'save-template':p=>service.saveTemplate(p),'load-template':p=>service.loadTemplate(p)};
  for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(`action-editor:${name}`, (_e,p)=>fn(p));
  const win = new BrowserWindow({width:1179, height:757, useContentSize:true, show:false,
    webPreferences:{preload:path.resolve(__dirname, '../preload.js'), backgroundThrottling:false}});
  await win.loadFile(path.resolve(__dirname,'../renderer/index.html'));
  const preview = process.argv.includes('--preview');
  if (preview) {
    await win.webContents.executeJavaScript(`window.electronShopPreview = () => new Promise(resolve => {
      window.finishPreview = resolve; document.title = 'shop-preview-ready';
    }); void 0`);
    win.webContents.on('page-title-updated', async (_e, title) => {
      if (title !== 'shop-preview-ready') return;
      const capture = await win.webContents.capturePage({x:0,y:0,width:1179,height:420});
      fs.writeFileSync(path.join(__dirname,'../../验收/店铺多选预览.png'),capture.toPNG());
      await win.webContents.executeJavaScript('window.finishPreview()');
    });
  }
  const layout = await win.webContents.executeJavaScript(`(${checkPicker.toString()})(${preview})`);
  const fresh = new ActionEditorService({storageDir});
  const shops = await fresh.listShops();
  assert.equal(shops.length, 3);
  assert.equal(shops.filter(s=>s.platform==='淘宝').length, 1);
  await assert.rejects(fresh.deleteShop({platform:'淘宝', id:shops[0].id}), /找不到/);
  const saved = await fresh.loadTemplate({platform:'抖音',category:'文胸'});
  assert.deepEqual(saved.shops.map(s=>s.name), ['抖音一店']);
  assert.equal(saved.listingSheet,sheet);
  await assert.rejects(fresh.saveTemplate({...saved,listingSheet:path.join(root,'bad.txt')}), /Excel/);
  await fresh.saveTemplate({...saved,shops,listingSheet:''});
  const clean=await fresh.loadTemplate(saved);
  assert.equal(clean.listingSheet,'');
  assert.deepEqual(clean.shops.map(s=>s.platform),['抖音','抖音']);
  assert.deepEqual(await fresh.listFlows(), ['测试']);
  console.log('PASS shop picker and persistence', layout);
  app.exit(0);
}).catch(err=>{console.error(err);app.exit(1)});
