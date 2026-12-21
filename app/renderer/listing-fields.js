'use strict';

function listingFields(editor) {
  const disabled = editor.running ? 'disabled' : '';
  return `<section class="listing-fields" aria-label="上架设置">
    <span id="shop-title">要上架的店铺</span>
    <button type="button" class="ae-meta-select ae-shop-toggle" data-ae-shops popovertarget="ae-shop-menu" ${disabled}>选择店铺</button>
    <section id="ae-shop-menu" popover="auto" aria-labelledby="shop-title">
      <div class="ae-shop-head"><strong>${escapeHtml(editor.workspace)} · 店铺</strong><span data-shop-count></span>
        <button type="button" data-shop-all>全选</button></div>
      <div class="ae-shop-list" data-shop-list></div>
      <form class="ae-shop-create"><input aria-label="新店铺名称" placeholder="输入店铺名称" maxlength="80" autocomplete="off" required>
        <button type="submit">创建店铺</button></form>
      <div class="ae-shop-note" role="status"></div>
    </section>
    <label for="listing-sheet">上架表格</label>
    <input readonly id="listing-sheet" placeholder="请选择本地 Excel 表格" ${disabled}>
    <button class="secondary-button" type="button" data-sheet-pick ${disabled}>选择表格</button>
    <button class="secondary-button" type="button" data-sheet-clear ${disabled}>清空</button>
  </section>`;
}

function bindListingFields(editor) {
  const platform = editor.workspace;
  const root = container.querySelector('.listing-fields');
  const find = selector => root.querySelector(selector);
  const menu = find('#ae-shop-menu'), toggle = find('[data-ae-shops]');
  const list = find('[data-shop-list]'), all = find('[data-shop-all]');
  const form = find('form'), input = form.querySelector('input');
  const sheet = find('#listing-sheet'), clear = find('[data-sheet-clear]');
  const note = find('.ae-shop-note');
  const active = () => root.isConnected && editor.workspace === platform && !editor.running;
  let choices = [], busy = false;

  function sync() {
    const names = editor.shops.map(shop=>shop.name);
    toggle.textContent = names.length > 1 ? `已选 ${names.length} 家店铺` : names[0] || '选择店铺（可多选）';
    toggle.title = names.join('、') || '选择或创建店铺';
    toggle.setAttribute('aria-label', `要上架的店铺，${toggle.title}`);
    toggle.classList.toggle('has-selection',names.length > 0);
    find('[data-shop-count]').textContent = `已选 ${names.length}/${choices.length}`;
    all.textContent = names.length && choices.length === names.length ? '清空选择' : '全选';
    all.disabled = busy || !choices.length;
    sheet.value = editor.listingSheet.split(/[\\/]/).pop();
    sheet.title = editor.listingSheet;
    clear.disabled = editor.running || !editor.listingSheet;
    find('[data-sheet-pick]').textContent = editor.listingSheet ? '更换表格' : '选择表格';
    window.dispatchEvent(new Event('canvas:listing'));
  }
  function redraw() {
    const ids = new Set(editor.shops.map(s=>s.id));
    list.innerHTML = choices.map((s,i)=>`<div class="ae-shop-row">
      <label><input type="checkbox" data-choice="${i}" ${ids.has(s.id)?'checked':''}><span>${escapeHtml(s.name)}</span></label>
      <button type="button" data-remove="${i}" aria-label="删除${escapeHtml(s.name)}">删除</button></div>`).join('') || '<p>此平台还没有店铺，可在下方创建</p>';
    sync();
  }
  function message(text,failed=false) {
    note.textContent = text;
    note.classList.toggle('is-error',failed);
  }
  async function update(operation) {
    if (!active() || busy) return;
    busy = true;
    form.inert = list.inert = all.disabled = true;
    try {
      const apply = await operation();
      if (!active()) return;
      apply();
      redraw();
      message('店铺清单按平台管理，勾选后请保存模板。');
    } catch (err) {
      const reason = err.message.split('Error: ').pop();
      if (menu.matches(':popover-open')) message(reason,true);
      else toast(reason,'error');
    } finally {
      busy = false;
      form.inert = list.inert = false;
      if (active()) sync();
    }
  }
  menu.addEventListener('beforetoggle',event=>{
    if (event.newState !== 'open') return;
    const rect = toggle.getBoundingClientRect();
    menu.style.top = `${rect.bottom + 6}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.left,window.innerWidth-336))}px`;
    menu.style.maxHeight = `${Math.max(120, window.innerHeight-rect.bottom-16)}px`;
    if (busy) return;
    list.textContent = '正在读取店铺…';
    choices = [];
    update(async()=>{
      const shops = await api.actionEditor.listShops();
      return ()=>{
        choices = shops.filter(s=>s.platform === platform);
        editor.shops = choices.filter(s=>editor.shops.some(old=>old.id===s.id));
      };
    });
  });
  list.addEventListener('change',()=>{
    editor.shops = [...list.querySelectorAll('input:checked')].map(el=>choices[el.dataset.choice]);
    sync();
  });
  all.onclick = ()=>{
    editor.shops = editor.shops.length === choices.length ? [] : choices.slice();
    redraw();
  };
  form.onsubmit = event=>{
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return message('请输入店铺名称',true);
    if (choices.some(s=>s.name===name)) return message('该平台已有同名店铺',true);
    update(async()=>{
      const shop = await api.actionEditor.createShop({platform,name});
      return ()=>{
        choices.push(shop);
        editor.shops.push(shop);
        input.value = '';
        requestAnimationFrame(()=>{list.scrollTop=list.scrollHeight; if (menu.matches(':popover-open')) input.focus();});
      };
    });
  };
  list.onclick = async event=>{
    const button = event.target.closest('[data-remove]');
    if (!button || busy || !active()) return;
    const shop = choices[button.dataset.remove];
    menu.hidePopover();
    const ok = await aeConfirm(`从「${platform}」的本地清单删除「${shop.name}」？此平台的所有模板都会取消选择该店铺，线上店铺不受影响。`);
    if (ok && active()) await update(async()=>{
      await api.actionEditor.deleteShop({platform,id:shop.id});
      for (const draft of workspaceDrafts.values()) {
        if (draft.platform === platform) draft.shops = draft.shops.filter(s=>s.id!==shop.id);
      }
      return ()=>{
        choices = choices.filter(s=>s.id!==shop.id);
        editor.shops = editor.shops.filter(s=>s.id!==shop.id);
      };
    });
    if (active() && !menu.matches(':popover-open')) menu.showPopover();
  };
  async function pickSheet() {
    if (!active() || workspaceBusy) return;
    try {
      const file = await api.actionEditor.choosePath({kind:'listing-sheet'});
      if (!file || !active()) return;
      if (!/\.xls[xmb]?$/i.test(file)) throw Error('请选择 Excel 工作簿');
      editor.listingSheet = file;
      sync();
    } catch (err) { toast(err.message,'error'); }
  }
  sheet.onclick = find('[data-sheet-pick]').onclick = pickSheet;
  clear.onclick = ()=>{editor.listingSheet = '';sync();};
  sync();
}
