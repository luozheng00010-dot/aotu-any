// DrissionPage 在商品管理 iframe 内执行此函数体。字段值通过参数传递，不拼入选择器。
return (async (field, value, seconds, allowCreate) => {
  const deadline = Date.now() + seconds * 1000;
  const created = [], skipped = [];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const all = (el, css) => el ? [...el.querySelectorAll(css)].filter(visible) : [];
  const clean = text => String(text || '').normalize('NFKC').replace(/\s+/g, '');
  const unique = (els, what) => {
    if (els.length > 1) throw Error(what + '不唯一');
    return els[0];
  };
  async function until(fn, message) {
    while (Date.now() < deadline) {
      const result = fn();
      if (result) return result;
      await sleep(100);
    }
    throw Error(message);
  }
  const root = () => unique(all(document, '#goodsReleaseDrawer.ant-drawer-open #douyin #douyin_newProductFormat'), '类目区域');
  const row = () => unique(all(root(), '[class*="categoryPropertyContainer"]').filter(el =>
    (el.querySelector('span') || el).textContent.trim() === field), '属性标签')?.closest('.ant-form-item');
  const button = (container, name) => unique(all(container, 'button').filter(b => clean(b.textContent) === name), name);
  function click(el) {
    if (!visible(el) || el.closest(':disabled,[aria-disabled=true],.ant-select-disabled,.ant-select-item-option-disabled'))
      throw Error('目标不可用');
    el.scrollIntoView({block:'nearest'});
    el.click();
  }
  function setValue(el, text) {
    if (!visible(el) || el.readOnly || el.disabled || !el.matches('input[type=text],input:not([type]),input[type=search],textarea'))
      throw Error('输入框不可编辑');
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text);
    el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }
  async function write(find) {
    const input = await until(find, '未找到输入框');
    if (input.value !== value) {
      setValue(input, value);
      await sleep(150);
      input.blur();
      await sleep(100);
    }
    await until(()=>find()?.value === value, '输入值与表格不符');
  }
  async function fabric() {
    const popup = () => unique(all(document,'.ant-popover,.ant-modal-content').filter(el =>
      clean(el.textContent).includes('设置面料材质') && el.querySelector('[placeholder*="面料材质"]')), '面料弹窗');
    if (!popup()) click(button(row(),'智能填写'));
    await write(()=>unique(all(popup(), 'input[placeholder*="面料材质"],textarea[placeholder*="面料材质"]'),'面料输入框'));
    click(button(popup(),'确认'));
    await until(()=>!popup(), '确认后面料弹窗未关闭');
    // 智能填写可能调整顺序，按名称及百分比成对比对，不依赖行号。
    const expected = [...value.matchAll(/(\d+(?:\.\d+)?)\s*[%％]\s*([\u4e00-\u9fff]+)/g)];
    await until(()=>{
      const labels=all(row(),'.ant-select-selection-item').map(e=>clean(e.title || e.textContent));
      const rates=all(row(),'input.ant-input').map(e=>e.value.trim());
      if (!labels.length || labels.length !== rates.length || rates.some(v=>!v)) return false;
      return !expected.length || (labels.length === expected.length && expected.every(([,pct,name])=>
        labels.some((label,i)=>label===name && Number(rates[i])===Number(pct))));
    }, '智能填写结果与面料不符，请核对成分及比例');
  }
  const select = () => unique(all(row(),'.ant-select'),'属性下拉框');
  const combo = () => select()?.querySelector('input[role=combobox]');
  let associatedMenu = null;
  function dropdown() {
    const input = combo();
    if (input?.getAttribute('aria-expanded') !== 'true') return null;
    const list = document.getElementById(input.getAttribute('aria-controls') || input.getAttribute('aria-owns'));
    let menu = list?.closest('.ant-select-dropdown');
    // 搜索无结果时可能移除 listbox，保留该输入框此前关联的浮层。
    if (menu) associatedMenu = menu;
    if (!menu && visible(associatedMenu)) menu = associatedMenu;
    if (!menu && allowCreate) {
      const open = all(document,'.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
      menu = unique(open.filter(d => createLink(d)), '当前属性下拉框');
      if (!menu && open.length === 1 && !open[0].querySelector('[role=listbox]') &&
          open[0].querySelector('.ant-select-item-empty,.ant-empty')) menu = open[0];
    }
    return visible(menu) && !menu.classList.contains('ant-select-dropdown-hidden') ? menu : null;
  }
  function toggle() {
    const target = select()?.querySelector('.ant-select-selector');
    if (!visible(target) || combo()?.disabled) throw Error('下拉框不可编辑');
    target.scrollIntoView({block:'nearest'});
    for (const type of ['mousedown','mouseup','click'])
      target.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,view:window}));
  }
  const selected = () => all(select(),'.ant-select-selection-item').map(el=>
    clean(el.title || el.querySelector('.ant-select-selection-item-content')?.textContent || el.textContent));
  const createLink = menu => unique(all(menu,'a,button,[role=button]').filter(e=>{
    const name = clean(e.textContent).replace(/^\+/,'');
    return !e.closest('.ant-select-item-option') && (name === '新建'+clean(field) ||
      (name === '新建' && menu === associatedMenu));
  }), '新建入口');
  const diyRow = '[class*="dropdown-options-and-add-input-index-space"]';
  const diyAdd = '[class*="dropdown-options-and-add-input-index-addBtn"]';
  const diyCancel = '[class*="dropdown-options-and-add-input-index-cancelBtn"]';
  async function createOption(target, menu, find) {
    // 上次执行失败后，聚水潭可能保留输入框而不再显示「新建」链接。
    const inline = () => unique(all(menu, diyRow).filter(el => el.querySelector('input')), '自定义属性编辑区');
    const editor = () => {
      const panels = all(document,'.ant-modal-content,.ant-popover-inner').filter(el =>
        clean(el.textContent).includes('新建'+clean(field)));
      const area = inline() || unique(panels,'新建弹窗') || (visible(menu) ? menu : dropdown());
      const input = unique(all(area,'input:not([type]),input[type=text],textarea')
        .filter(e=>!e.readOnly && !e.disabled && e.getAttribute('role')!=='combobox'),'新建输入框');
      return input && {area,input};
    };
    const picked = () => selected().includes(clean(target));
    try {
      if (!inline()) {
        const link = createLink(menu);
        if (!link) throw Error('无新建入口');
        click(link);
      }
      const form = await until(()=>picked() || editor() || find(), '未识别新建输入框');
      if (form.input) {
        if (form.input.value !== target) setValue(form.input,target);
        await sleep(150);
        const current = editor();
        if (!current || current.input.value !== target) throw Error('新建值与表格不一致，未确认');
        const area = current.input.closest(diyRow) || current.area;
        // 聚水潭的绿色对钩是空 div，旁边的红叉是 cancelBtn，不能按位置猜或回车提交。
        const check = unique(all(area,diyAdd), '新建对钩');
        const confirm = check || unique(all(area,'button,a,[role=button]').filter(b=>
          !b.closest('.ant-select-item-option') && ['确定','确认','添加','保存','新建'].includes(clean(b.textContent).replace(/^\+/,''))), '新建确认按钮')
          || unique(all(area,'.anticon-check,[aria-label="check"]').filter(e=>!e.closest('.ant-select-item-option')), '新建确认图标');
        if (!confirm) throw Error('未识别新建对钩');
        click(check || confirm.closest('button,a,[role=button]') || confirm);
      }
      await sleep(200);
      if (!picked() && !dropdown() && !editor()) toggle();
      const result = await until(()=>picked() || find(), '未确认新建结果');
      if (result !== true) click(result);
      await until(picked, '新建后未选中');
      created.push(target);
    } catch (error) {
      skipped.push(target + '（' + error.message + '）');
      // 只取消当前编辑行或同名新建弹窗，不再次确认，也不触碰发布页按钮。
      try {
        const area = inline() || editor()?.area;
        const cancel = unique(all(area,diyCancel),'取消新建') || button(area,'取消');
        if (cancel) { click(cancel); await sleep(120); }
      } catch { /* 由 fillSelect 收起当前下拉框 */ }
    }
  }
  async function option(target) {
    if (!dropdown()) toggle();
    await until(dropdown,'下拉列表未打开');
    const find = () => unique(all(dropdown(),'.ant-select-item-option').filter(e=>
      clean(e.title || e.querySelector('.ant-select-item-option-content')?.textContent || e.textContent) === clean(target)), '候选项');
    if (!find() && !combo().readOnly) {
      setValue(combo(),target);
      await sleep(220);
    }
    // 只读多选框使用虚拟滚动，依次查找实际渲染的选项，绝不按序号猜选。
    const holder = dropdown()?.querySelector('.rc-virtual-list-holder');
    if (!find() && holder && holder.scrollHeight > holder.clientHeight) {
      holder.scrollTop = 0;
      await sleep(100);
      while (!find() && Date.now() < deadline && holder.isConnected) {
        const previous = holder.scrollTop;
        holder.scrollTop += Math.max(1, Math.floor(holder.clientHeight * 0.8));
        await sleep(120);
        if (holder.scrollTop <= previous) break;
      }
    }
    if (allowCreate && !find()) {
      // 等待搜索和虚拟列表重绘完成后再判定缺项，避免重复新建。
      await sleep(350);
      const current = await until(()=>{
        const menu = dropdown();
        return menu && !select().classList.contains('ant-select-loading') &&
          !menu.querySelector('.ant-spin-spinning,[aria-busy=true]') && menu;
      },'下拉框未完成加载');
      if (!find()) return createOption(target, current, find);
    }
    const item = await until(find, '未找到精确选项「'+target+'」');
    click(item);
    await until(()=>selected().includes(clean(target)), '选中后回读不符：'+target);
  }
  async function fillSelect() {
    const multi = select().classList.contains('ant-select-multiple');
    const targets = multi ? [...new Set(value.split(/[,，、;；\n]/).map(s=>s.trim()).filter(Boolean))] : [value];
    if (!targets.length) throw Error('无有效选项');
    const wanted = targets.map(clean);
    try {
      for (const target of targets) {
        if (!selected().includes(clean(target))) await option(target);
        if (skipped.length && Date.now() >= deadline) return;
      }
      if (skipped.length) return; // 部分缺项时保留原有多选值，不清空整栏。
      if (multi) {
        for (const tag of all(select(),'.ant-select-selection-item')) {
          const label = clean(tag.title || tag.querySelector('.ant-select-selection-item-content')?.textContent || tag.textContent);
          if (!wanted.includes(label)) click(tag.querySelector('.ant-select-selection-item-remove'));
        }
      }
    } finally {
      if (dropdown()) { combo().blur(); await sleep(120); if (dropdown()) toggle(); }
    }
    await until(()=>selected().length===wanted.length && wanted.every(t=>selected().includes(t)), '选择结果与表格不符');
  }
  try {
    await until(root,'未找到抖音发布页类目属性区');
    if (!row()) {
      const expand = unique(all(root(),'a').filter(e=>clean(e.textContent)==='展开'),'展开入口');
      if (expand) click(expand);
    }
    await until(row,'未找到对应属性');
    if (field === '面料材质') await fabric();
    else if (select()) await fillSelect();
    else await write(()=>unique(all(row(),'input.ant-input,textarea.ant-input'),'属性输入框'));
    return {ok:true,created:created.join('、'),skipped:skipped.join('、')};
  } catch (error) { return {error:error.message,created:created.join('、'),skipped:skipped.join('、')}; }
})(arguments[0], arguments[1], arguments[2], arguments[3]);
