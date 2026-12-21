'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const path=require('node:path'), fs=require('node:fs'), assert=require('node:assert/strict');
const out=path.resolve(__dirname,'../../验收');
app.setPath('userData',path.join(out,'image-test'));
app.disableHardwareAcceleration();
const live=process.argv.includes('--live');
async function checkImages(live) {
  const el=id=>document.getElementById('assist-'+id);
  const count=()=>el('images').children.length;
  const verify=(ok,msg)=>{if(!ok)throw Error(msg)};
  const wait=async(button)=>{
    const end=Date.now()+105000;
    while(el(button).disabled){verify(Date.now()<end,'等待超时');await new Promise(r=>setTimeout(r,30))}
  };
  async function add(start,n,method) {
    const dt=new DataTransfer();
    for(let i=start;i<start+n;i++){
      const c=document.createElement('canvas');c.width=128;c.height=128;
      const ctx=c.getContext('2d');ctx.fillStyle=i===0?'red':i===19?'blue':`hsl(${i*5+60},100%,45%)`;ctx.fillRect(0,0,128,128);
      const file=await new Promise(r=>c.toBlob(r,'image/png'));
      dt.items.add(new File([file],`image-${i}.png`,{type:'image/png'}));
    }
    if(method==='choose'){el('files').files=dt.files;el('files').dispatchEvent(new Event('change'))}
    if(method==='paste')el('input').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:dt}));
    if(method==='drop')el('input').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}));
    await wait('add');
  }
  await add(0,18,'choose');verify(count()===18,'多选');
  await add(18,1,'paste');verify(count()===19,'粘贴');
  await add(19,1,'drop');verify(count()===20,'拖放');
  await add(20,1,'choose');verify(count()===20 && el('image-error').innerText.includes('20'),'超限');
  el('images').lastChild.querySelector('button').click();verify(count()===19,'删除');
  await add(19,1,'choose');
  if(live)el('input').value='只回答我上传了几张图片，以及第一张和最后一张各是什么颜色。请用阿拉伯数字和中文回答，不使用工具。';
  el('submit').click();await wait('add');
  if(!live){verify(count()===20,'失败重试');el('submit').click();await wait('add')}
  verify(count()===0,el('chat').innerText.slice(-250));
  const answer=el('chat').lastElementChild.textContent;
  verify(el('chat').querySelectorAll('.ai-sent-images').length>0,'聊天缩略图');
  return answer;
}
app.whenReady().then(async()=>{
  const win=new BrowserWindow({width:1350,height:880,show:false,webPreferences:{preload:path.resolve(__dirname,'../preload.js'),offscreen:true,backgroundThrottling:false}});
  for(const [k,v] of Object.entries({'list-flows':[],'get-history':[],status:{pythonAvailable:true,workerAvailable:true}}))ipcMain.handle('action-editor:'+k,()=>v);
  ipcMain.handle('app:debug-port',()=>17532);
  let calls=0;
  if(live)require('../src/ai-service.cjs').registerAi({app,ipcMain,getWindow:()=>win});
  else ipcMain.handle('canvas-ai:send',(evt,p)=>{
    assert.equal(p.images.length,20);assert.ok(p.images.every(i=>i instanceof Uint8Array));
    if(++calls===1)throw Error('模拟失败');
    evt.sender.send('canvas-ai:event',{type:'text',text:'20 红 蓝'});return {ops:null};
  });
  await win.loadFile(path.resolve(__dirname,'../renderer/index.html'));
  const answer=await win.webContents.executeJavaScript(`(${checkImages.toString()})(${live})`);
  console.log('answer',answer.slice(-250));assert.match(answer,/20[\s\S]*红[\s\S]*蓝/);
  if(live)fs.writeFileSync(path.join(out,'图片对话.png'),(await win.webContents.capturePage()).toPNG());
  console.log('PASS',live?'live':'mock');app.quit();
}).catch(err=>{console.error(err);app.exit(1)});
