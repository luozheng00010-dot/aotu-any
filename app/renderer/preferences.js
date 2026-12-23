'use strict';

(() => {
  const open = document.querySelector('#open-preferences');
  const dialog = document.querySelector('#canvas-settings');
  const find = selector => dialog.querySelector(selector);
  const shops = find('[data-shops]'), sizes = find('[data-sizes]');
  const note = find('[role=alert]');
  const tabs = dialog.querySelectorAll('nav button');
  const mappings = new Map();

  function show(tab) {
    for (const button of tabs) {
      button.setAttribute('aria-pressed', String(tab === button));
      find('#'+button.getAttribute('aria-controls')).hidden = tab !== button;
    }
    note.textContent = '';
  }
  tabs.forEach(tab => tab.onclick = () => show(tab));
  dialog.querySelectorAll('[data-dismiss]').forEach(button => button.onclick = () => dialog.close());
  dialog.oncancel = event => { if (dialog.inert) event.preventDefault(); };
  dialog.oninput = () => { note.textContent = ''; };

  function addSize({source='', targets:saved=[]} = {}) {
    const targets = [...saved];
    const row = document.createElement('div');
    row.className = 'pref-row';
    row.innerHTML = `<input aria-label="表格尺码" placeholder="表格尺码">
      <div class="pref-tags"><input aria-label="映射成尺码" placeholder="输入后按回车"><small></small></div>
      <button class="pref-remove" aria-label="删除映射" title="删除映射">×</button>`;
    const [from, input] = row.querySelectorAll('input');
    const box = input.parentElement;
    from.value = source;
    sizes.append(row);
    row.querySelector('.pref-remove').onclick = () => {
      mappings.delete(row);
      row.remove();
      note.textContent = '';
    };
    function draw() {
      box.querySelectorAll('button').forEach(b=>b.remove());
      targets.forEach((value,index) => {
        const tag = document.createElement('button');
        tag.textContent = value + ' ×';
        tag.title = '移除 '+value;
        tag.setAttribute('aria-label',tag.title);
        tag.onclick = () => {
          targets.splice(index,1);
          note.textContent = '';
          draw();
          input.focus();
        };
        box.insertBefore(tag,input);
      });
      input.hidden = targets.length === 3;
      box.querySelector('small').textContent = `${targets.length}/3`;
    }
    function commit() {
      const value = input.value.trim();
      if (!value) return;
      if (targets.includes(value)) throw Error('映射尺码重复：'+value);
      if (targets.length >= 3) throw Error('每行最多 3 个映射尺码');
      targets.push(value);
      input.value = '';
      draw();
    }
    box.onclick = e => { if (e.target === box) input.focus(); };
    input.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Enter') return;
      e.preventDefault();
      note.textContent = '';
      try { commit(); } catch (error) { note.textContent = error.message; input.select(); }
    };
    mappings.set(row,{from, input, targets, commit});
    draw();
    return from;
  }
  find('[data-add-size]').onclick = () => addSize().focus();

  open.onclick = async () => {
    open.disabled = true;
    try {
      const [list, prefs] = await Promise.all([api.actionEditor.listShops(),api.actionEditor.loadPreferences()]);
      const defaults = new Map(prefs.templates.map(t=>[t.shopId,t.value]));
      const order = new Set([...AE_PLATFORMS,...list.map(s=>s.platform)]);
      shops.replaceChildren();
      for (const platform of order) {
        const group = list.filter(s=>s.platform===platform).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
        for (const shop of group) {
          const row = document.createElement('label');
          row.className = 'pref-row';
          row.innerHTML = '<span></span><span></span><input placeholder="默认模版">';
          row.children[0].textContent = platform;
          row.children[1].textContent = shop.name;
          const input = row.querySelector('input');
          input.dataset.shopId = shop.id;
          input.value = defaults.get(shop.id) || '';
          shops.append(row);
        }
      }
      if (!list.length) shops.innerHTML = '<p>暂无店铺</p>';
      sizes.replaceChildren();
      mappings.clear();
      prefs.sizes.forEach(addSize);
      if (!mappings.size) addSize();
      show(tabs[0]);
      dialog.showModal();
      dialog.querySelectorAll('section').forEach(s=>s.scrollTop=0);
    } catch (error) { toast('设置读取失败：'+error.message,'error'); }
    finally { open.disabled = false; }
  };

  find('[data-save-settings]').onclick = async () => {
    const data = {templates:[], sizes:[]};
    for (const input of shops.querySelectorAll('input')) {
      const value = input.value.trim();
      if (value) data.templates.push({shopId:input.dataset.shopId,value});
    }
    const seen = new Set();
    for (const {from,input,targets,commit} of mappings.values()) {
      const source = from.value.trim();
      try {
        commit();
        if (!source && !targets.length) continue;
        if (!source || !targets.length) throw Error('请填写表格尺码和对应的映射尺码');
        if (seen.has(source)) throw Error('表格尺码重复：'+source);
        seen.add(source);
        data.sizes.push({source,targets});
      } catch (error) {
        show(tabs[1]);
        note.textContent = error.message;
        (!source || seen.has(source) ? from : input).focus();
        return;
      }
    }
    dialog.inert = true;
    try {
      await api.actionEditor.savePreferences(data);
      dialog.close();
      toast('设置已保存');
    } catch (error) { note.textContent = '保存失败：'+error.message; }
    finally { dialog.inert = false; }
  };
})();
