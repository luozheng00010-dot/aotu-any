'use strict';
(() => {
  const ui = id => document.getElementById('assist-' + id);
  const assistant = api.assistant;
  const panel = document.getElementById('assist');
  const draft = window.AiDraft;
  let pending, undo, response, busy = false, serial = 0, pages = [];
  const uploads = [];
  const images = window.AiImages;
  const compose = panel.querySelector('.ai-compose');
  function thumbnails(items, editable) {
    const strip = editable ? ui('images') : document.createElement('div');
    if (!editable) strip.className = 'ai-sent-images';
    strip.replaceChildren();
    for (const item of items) {
      const img = new Image();
      img.alt = img.title = item.name;
      img.src = item.thumb;
      if (!editable) { strip.append(img); continue; }
      const frame = document.createElement('figure');
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×';
      remove.setAttribute('aria-label','移除 '+item.name);
      remove.onclick = ()=>{
        if (busy) return;
        uploads.splice(uploads.indexOf(item),1);
        ui('image-error').textContent = '';
        thumbnails(uploads,true);
      };
      frame.append(img,remove); strip.append(frame);
    }
    if (editable) {
      ui('add').textContent = items.length ? `图片 ${items.length}/${images.maxCount}` : '＋ 图片';
      ui('add').title = `选择、粘贴或拖入图片，每条最多 ${images.maxCount} 张`;
      strip.scrollTop = strip.scrollHeight;
    }
    return strip;
  }
  let preparing = false;
  async function prepare(file) {
    const type = images.format(new Uint8Array(await file.slice(0,12).arrayBuffer()));
    if (type !== file.type) throw Error('图片格式与扩展名不符');
    const bitmap = await createImageBitmap(file).catch(()=>{throw Error('图片无法解码，请检查文件');});
    try {
      const {width,height} = bitmap;
      if (width * height > 64000000 || Math.max(width,height) > 65535) throw Error('单张图片最多 6400 万像素，长边最多 65535 像素');
      const canvas = document.createElement('canvas');
      function draw(scale) {
        canvas.width = Math.max(1,Math.floor(width*scale));
        canvas.height = Math.max(1,Math.floor(height*scale));
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
      }
      draw(Math.min(1,160 / Math.max(width,height)));
      const thumb = canvas.toDataURL('image/png');
      // 限制单次 IPC 消息占用。大图按 DSH 的归一化像素预算缩放。
      let blob = file;
      if (file.size > 4 * 1024 ** 2) {
        let scale = Math.min(1,8192/Math.max(width,height),Math.sqrt(4194304/(width*height)));
        do {
          draw(scale);
          blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',0.94));
          if (!blob) throw Error('图片处理失败，请重试');
          scale *= 0.8;
        } while (blob.size > 4 * 1024 ** 2);
      }
      return {name:file.name, type, size:file.size, blob, thumb};
    } finally { bitmap.close(); }
  }
  async function addFiles(files) {
    if (busy || preparing || !files.length) return;
    preparing = true; context();
    ui('image-error').textContent = '';
    try {
      images.check([...uploads,...files]);
      const batch = [];
      for (const file of files) batch.push(await prepare(file));
      uploads.push(...batch);
      thumbnails(uploads,true);
    } catch(err) { ui('image-error').textContent = err.message; }
    finally { preparing = false; context(); ui('input').focus(); }
  }
  ui('add').onclick = ()=>ui('files').click();
  ui('files').onchange = event=>{
    const files = [...event.target.files]; event.target.value = ''; void addFiles(files);
  };
  panel.addEventListener('paste',event=>{
    const files = [...event.clipboardData.files];
    if (files.length) { event.preventDefault(); void addFiles(files); }
  });
  panel.addEventListener('dragover',event=>{
    if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); compose.classList.add('dragging'); }
  });
  panel.addEventListener('dragleave',event=>{ if (!panel.contains(event.relatedTarget)) compose.classList.remove('dragging'); });
  panel.addEventListener('drop',event=>{
    event.preventDefault(); compose.classList.remove('dragging'); void addFiles([...event.dataTransfer.files]);
  });
  thumbnails(uploads,true);
  function selected(e) { return e.blocks.findIndex(b => b.uid === e.selectedUid) + 1; }
  function revision(e) {
    return JSON.stringify([e.workspace, e.flowName, e.category, e.platform, e.shops.map(s=>s.id), e.listingSheet, e.groups.map(g=>[g.id,g.name]),
      e.blocks.map(b=>[b.uid,b.action,b.params,b.groupId])]);
  }
  function context() {
    const e = ensureAeState();
    const i = selected(e);
    const line = `${e.flowName || '新流程'} · ${e.blocks.length} 步${i ? ` · 已选第 ${i} 步` : ''}`;
    ui('context').textContent = ui('context').title = line;
    const locked = busy || e.running || e.webCapture.active || e.captureConfirm || e.mouse.tracking;
    ui('undo').disabled = !!(locked || !undo || pending || revision(e) !== undo.rev);
    ui('apply').disabled = !!(locked || !pending || revision(e) !== pending.rev);
    ui('count').textContent = pending && revision(e) !== pending.rev ? '草稿已变更，请放弃后重新生成' : `待确认 · ${pending?.changes.length || 0} 项变更`;
    ui('submit').disabled = !!(!busy && (preparing || pending || locked));
    ui('add').disabled = busy || preparing;
    ui('images').inert = busy || preparing;
    ui('sample').disabled = !!(pending || locked);
    ui('submit').textContent = busy ? '停止' : '发送 ↑';
    ui('input').disabled = busy;
    ui('reset').disabled = busy || preparing;
  }
  function show(open) {
    panel.hidden = !open;
    ui('toggle').setAttribute('aria-expanded', String(open));
    window.dispatchEvent(new Event('resize'));
  }
  function message(text,kind = '') {
    ui('welcome').hidden = true;
    const el = document.createElement('div');
    el.className = 'ai-message ' + kind;
    el.textContent = text;
    ui('chat').append(el);
    ui('chat').scrollTop = ui('chat').scrollHeight;
    return el;
  }
  function error(err) { message(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/,''),'problem'); }
  function preview(ops, rev) {
    const e = ensureAeState();
    if (revision(e) !== rev) throw Error('你已编辑或切换流程，本次提案已过期。请根据当前草稿重新生成。');
    const plan = draft.plan(e.blocks,AE_LIBRARY,ops);
    const issue = aeValidateFlow(plan.blocks);
    if (issue) throw Error(issue);
    pending = {...plan,rev};
    ui('changes').replaceChildren(...pending.changes.map(c=>{
      const item = document.createElement('div');
      item.textContent = `${c.label}\n${c.detail}`;
      return item;
    }));
    ui('preview').hidden = false;
    context();
  }
  function dismiss() { pending = null; ui('preview').hidden = true; context(); }
  function apply(blocks,uid) {
    const e = ensureAeState();
    e.blocks = blocks.map(b=>({...b,status:'idle',output:''}));
    e.selectedUid = e.blocks.some(b=>b.uid === uid) ? uid : null;
    e.rerunFrom = null;
    e.checkedIds = [];
    render();
    if (e.selectedUid) container.querySelector('.ae-block.is-selected')?.scrollIntoView({block:'nearest'});
  }
  ui('apply').onclick = ()=>{
    context();
    if (ui('apply').disabled) return;
    const e = ensureAeState();
    undo = {blocks:structuredClone(e.blocks),uid:e.selectedUid};
    const next = pending.blocks;
    const changed = next.find((b,i)=>b.uid!==e.blocks[i]?.uid || JSON.stringify(b.params)!==JSON.stringify(e.blocks[i]?.params));
    apply(next,changed?.uid || e.selectedUid);
    undo.rev = revision(e);
    dismiss();
    message('已应用到草稿。检查后可用画布上方的「保存」保留修改。');
  };
  ui('undo').onclick = ()=>{
    context();
    if (ui('undo').disabled) return;
    apply(undo.blocks,undo.uid);
    undo = null;
    context();
    message('已撤销上次应用。磁盘中的流程未改变。');
  };
  ui('dismiss').onclick = ()=>{ dismiss(); message('已放弃提案，草稿保持原样。'); };
  ui('sample').onclick = ()=>{
    const e = ensureAeState();
    try {
      preview([{op:'insert',after:e.blocks.length,action:'wait',params:{seconds:'2'}}],revision(e));
      message('离线示例 · 在末尾插入等待 2 秒。可应用后撤销，未调用模型。');
    } catch(err) { error(err); }
  };
  ui('toggle').onclick = ()=>show(panel.hidden);
  ui('hide').onclick = ()=>show(false);
  panel.querySelectorAll('[data-ask]').forEach(b=>b.onclick=()=>{ ui('input').value=b.dataset.ask; ui('input').focus(); });
  function clearPages() {
    pages = [];
    ui('page').replaceChildren(new Option('不附加网页',''));
    pageSummary();
  }
  function pageSummary() {
    const page = pages[Number(ui('page').value)-1];
    ui('attach').querySelector('summary').textContent = page ? '本轮只读 · ' + page.title.slice(0,32) : '附加网页 · 仅本轮只读';
  }
  ui('page').onchange = pageSummary;
  ui('port').oninput = clearPages;
  ui('attach').ontoggle = ()=>{
    const port = aeWebContext().port;
    if (ui('attach').open && !pages.length && /^\d+$/.test(port)) ui('port').value = port;
  };
  ui('load-pages').onclick = async()=>{
    clearPages();
    const port = Number(ui('port').value);
    ui('load-pages').disabled = true;
    try {
      const result = await assistant.pages(port);
      if (Number(ui('port').value) !== port) return;
      pages = result.pages.map(p=>({...p,port}));
      if (!pages.length) throw Error('没有可用网页，请先在调试浏览器打开页面。');
      pages.forEach((p,i)=>ui('page').add(new Option(`${p.title} · ${p.url}`,String(i+1))));
      ui('page').focus();
    } catch(err) { error(err); } finally { ui('load-pages').disabled = false; }
  };
  function status(text) { ui('state').textContent = ui('state').title = text; }
  assistant.onEvent(event=>{
    if (!busy) return;
    if (event.type === 'text') {
      if (!response) response = message('');
      response.append(document.createTextNode(event.text));
      ui('chat').scrollTop = ui('chat').scrollHeight;
    } else if (event.type === 'connected') status('DSH · 已连接');
    else if (event.type === 'error') error(event.text);
    else if (event.text) status(event.text);
  });
  async function stop(clear) {
    serial++;
    busy = false;
    response = null;
    if (clear) {
      dismiss(); clearPages();
      uploads.length = 0; thumbnails(uploads,true); ui('image-error').textContent = '';
      ui('chat').querySelectorAll('.ai-message').forEach(el=>el.remove());
      ui('welcome').hidden = false;
      ui('input').value = '';
    } else message('已停止本次请求并断开会话，未应用任何变更。');
    status('DSH · 发送时连接');
    context();
    try { await assistant.reset(); } catch(err) { error(err); }
  }
  async function send() {
    if (busy) return stop(false);
    context();
    if (ui('submit').disabled) return;
    const text = ui('input').value.trim();
    if (!text && !uploads.length) { ui('input').focus(); return; }
    const e = ensureAeState();
    const rev = revision(e);
    const page = pages[Number(ui('page').value)-1];
    const outgoing = message(text + (page ? '\n附加网页 · '+page.title : ''),'me');
    if (uploads.length) outgoing.prepend(thumbnails(uploads,false));
    ui('chat').scrollTop = ui('chat').scrollHeight;
    ui('image-error').textContent = '';
    clearPages(); ui('attach').open = false;
    ui('input').value = '';
    busy = true; response = null;
    context();
    status('DSH · 处理中…');
    const id = ++serial;
    try {
      const blocks = e.blocks.map(({uid,action,params,label,status,groupId})=>({uid,action,params,label,status,groupId}));
      const attachments = await Promise.all(uploads.map(async item=>new Uint8Array(await item.blob.arrayBuffer())));
      if (id !== serial) return;
      const result = await assistant.send({text:text || '请分析我上传的图片。',images:attachments,page,blocks,actions:AE_LIBRARY,selected:selected(e)});
      if (id !== serial) return;
      uploads.length = 0; thumbnails(uploads,true);
      status('DSH · 本轮完成');
      if (response) response.textContent = response.textContent.replace(/\*\*([^*\n]+)\*\*/g,'$1');
      if (result.ops) preview(result.ops, rev);
      else if (!response) message('本轮未生成回复或提案，请检查 DSH 会话。','problem');
    } catch(err) {
      if (id === serial) { status('DSH · 未应用'); error(err); ui('input').value = text; }
    } finally { if (id === serial) { busy = false; context(); } }
  }
  ui('reset').onclick = ()=>stop(true);
  ui('submit').onclick = send;
  ui('input').onkeydown = event=>{
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); }
  };
  window.addEventListener('canvas:render',context);
  window.addEventListener('canvas:listing',context);
  container.addEventListener('input',context);
  container.addEventListener('change',context);
  context();
})();
