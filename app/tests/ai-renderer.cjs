'use strict';
// 无界面渲染器集成测试。只加载副本的页面与预加载脚本，桩服务无运行/保存接口。
const {app,BrowserWindow,ipcMain} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const target = path.resolve(__dirname,'../../验收');
const data = path.join(target,'renderer-test');
fs.mkdirSync(data,{recursive:true});
app.setPath('userData',data);
app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
  const win = new BrowserWindow({show:false,width:1480,height:940,webPreferences:{preload:path.resolve(__dirname,'../preload.js'),offscreen:true,contextIsolation:true,nodeIntegration:false}});
  const web = win.webContents;
  const js = s => web.executeJavaScript(s);
  const problems = [];
  web.on('console-message',(_e,level,message)=>{if(level>=3)problems.push(message)});
  ipcMain.handle('action-editor:status',()=>({pythonAvailable:true,workerAvailable:true}));
  ipcMain.handle('app:debug-port',()=>17532);
  for(const name of ['list-flows','get-history'])ipcMain.handle('action-editor:'+name,()=>[]);
  const live = process.argv.includes('--live');
  if(live) require('../src/ai-service.cjs').registerAi({app,ipcMain,getWindow:()=>win});
  else {
    ipcMain.handle('canvas-ai:reset',()=>true);
    ipcMain.handle('canvas-ai:send',(event,input)=>{
      assert.equal(input.blocks.length,0);
      assert.ok(input.actions.find(a=>a.id==='wait'));
      event.sender.send('canvas-ai:event',{type:'text',text:'已生成建议，请审核。'});
      return {ops:[{op:'insert',after:0,action:'wait',params:{seconds:'2'}}]};
    });
  }
  await win.loadFile(path.resolve(__dirname,'../renderer/index.html'));
  await js(`(async()=>{await new Promise(r=>setTimeout(r,250));document.getElementById('assist-sample').click()})()`);
  assert.equal(await js(`document.getElementById('assist-preview').hidden`),false);
  assert.equal(await js('ensureAeState().blocks.length'),0);
  await js(`document.getElementById('assist-apply').click()`);
  assert.equal(await js('ensureAeState().blocks[0].params.seconds'),'2');
  await js(`document.getElementById('assist-undo').click()`);
  assert.equal(await js('ensureAeState().blocks.length'),0);
  await js(`(async()=>{document.getElementById('assist-reset').click();document.getElementById('assist-input').value='在空白流程中新增一步等待 2 秒，请调用 propose 提交预览。不要执行。'; document.getElementById('assist-submit').click();await new Promise((resolve,reject)=>{const end=Date.now()+110000;const timer=setInterval(()=>{if(!document.getElementById('assist-preview').hidden){clearInterval(timer);resolve()}else if(document.querySelector('.ai-message.problem') || Date.now()>end){clearInterval(timer);reject(new Error(document.getElementById('assist-chat').innerText.slice(-250)))}},100)})})()`);
  assert.equal(await js('ensureAeState().blocks.length'),0);
  assert.equal(await js(`document.querySelector('.standalone-shell').scrollWidth <= document.querySelector('.standalone-shell').clientWidth`),true);
  if(live) fs.writeFileSync(path.join(target,'助手预览.png'),(await web.capturePage()).toPNG());
  await js(`ensureAeState().category = '测试';render()`);
  assert.equal(await js(`document.getElementById('assist-apply').disabled`),true);
  await js(`document.getElementById('assist-apply').click()`);
  assert.equal(await js('ensureAeState().blocks.length'),0);
  assert.deepEqual(problems,[]);
  console.log('PASS',live?'live':'mock','preview / apply / undo / conflict / layout');
  app.quit();
}).catch(err=>{console.error(err);app.exit(1)});
