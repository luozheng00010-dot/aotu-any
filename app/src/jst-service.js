// 仅最后的独立发布动作允许提交至草稿箱。
return (async (number, action, data, seconds) => {
  const {freight, sizes, cups} = JSON.parse(data);
  const deadline = Date.now()+seconds*1000;
  const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility==='visible';
  const find = (el,css) => [...el.querySelectorAll(css)].filter(visible);
  const text = el => el?.textContent.trim();
  const unique = items => items.length===1 ? items[0] : null;
  const check = (ok,msg) => { if (!ok) throw Error(msg); };
  const root = unique(find(document,'#goodsReleaseDrawer.ant-drawer-open #douyin'));
  function guard() {
    check(Date.now()<deadline,'服务与尺码设置操作超时');
    check(visible(root) && root.closest('#goodsReleaseDrawer.ant-drawer-open'),'抖音发布页面已变化');
    const code = unique(find(root,'#douyin_newProductFormat [class*="categoryPropertyContainer"]')
      .filter(e=>text(e.querySelector('span')||e)==='货号'));
    check(number && code?.closest('.ant-form-item')?.querySelector('input.ant-input')?.value.trim()===number,'页面货号与锁定商品不符');
  }
  async function wait(fn,msg,ms=6000) {
    const end = Math.min(deadline,Date.now()+ms);
    do {
      guard();
      const result=fn();
      if (result) return result;
      await sleep(120);
    } while (Date.now()<end);
    throw Error(msg);
  }
  function reveal(el) { el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}); }
  function click(el) {
    guard();
    check(visible(el) && !el.disabled,'目标控件不可用');
    el.click();
  }
  function type(el,value) {
    guard();
    check(visible(el) && !el.disabled && !el.readOnly,'输入框不可编辑');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
    el.dispatchEvent(new InputEvent('input',{bubbles:true,data:value,inputType:'insertText'}));
  }
  async function section(name) {
    const label = await wait(()=>{
      const target=unique(find(root,`label[title="${name}"]`));
      if (!target) {
        const outer=root.closest('.ant-drawer-body');
        if (outer) outer.scrollTop=outer.scrollTop+outer.clientHeight>=outer.scrollHeight-1 ? 0 : outer.scrollTop+outer.clientHeight*0.65;
      }
      return target;
    },'未找到'+name,15000);
    reveal(label);
    await sleep(300);
    return label.closest('.ant-form-item');
  }
  async function radio(area,name) {
    const input=()=>unique(find(area,'label').filter(e=>text(e)===name))?.querySelector('input[type=radio]');
    const el=await wait(input,'找不到'+name);
    if (!el.checked) click(el);
    await sleep(250);
    await wait(()=>input()?.checked,name+'未选中');
  }
  const expanded = input=>input?.getAttribute('aria-expanded')==='true';
  function toggle(input) {
    guard();
    const trigger=input.closest('.ant-select')?.querySelector('.ant-select-selector');
    check(visible(trigger) && !input.disabled,'下拉框不可用');
    for (const type of ['mousedown','mouseup','click'])
      trigger.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,view:window}));
  }
  async function open(input) {
    if (!expanded(input)) { reveal(input.closest('.ant-select')); toggle(input); }
    await wait(()=>expanded(input),'下拉框未展开');
  }
  async function chooseFreight() {
    const area=await section('运费模板');
    const rows=()=>find(area,'[id^="douyin_shopShelvesFreights_"][id$="_data"]');
    const field=name=>{
      const row=unique(rows().filter(r=>[...r.children].some(e=>text(e)===name)));
      return row && unique(find(row,'input[role=combobox]'));
    };
    const selected=({name,value})=>{
      const input=field(name);
      const item=input?.closest('.ant-select').querySelector('.ant-select-selection-item');
      return !expanded(input) && item && [item.title,text(item)].includes(value);
    };
    await wait(()=>freight.length && rows().length===freight.length && freight.every(f=>field(f.name)),'运费模板店铺与画布勾选不一致');
    for (const entry of freight) {
      const {name,value}=entry;
      if (selected(entry)) continue;
      const input=field(name);
      await open(input);
      const dropdown=()=>{
        const list=document.getElementById(input.getAttribute('aria-controls')||input.getAttribute('aria-owns'));
        const popup=list?.closest('.ant-select-dropdown');
        if (!expanded(input)||!visible(popup)||popup.classList.contains('ant-select-dropdown-hidden')) return;
        return popup;
      };
      const popup=await wait(dropdown,`${name} 运费模板列表未打开`);
      const holder=await wait(()=>popup.querySelector('.rc-virtual-list-holder') ||
        (popup.querySelector('.ant-select-item-option') && popup),`${name} 运费模板列表为空`);
      holder.scrollTop=0;
      let option, bottomSince=0;
      while (Date.now()<deadline) {
        await sleep(220);
        guard();
        check(field(name)===input && dropdown()===popup && holder.isConnected,`${name} 运费模板列表已变化`);
        if (popup.querySelector('.ant-spin-spinning')) continue;
        const bounds=holder.getBoundingClientRect();
        const items=find(holder,'.ant-select-item-option').filter(e=>{
          const rect=e.getBoundingClientRect();
          return rect.bottom>bounds.top && rect.top<bounds.bottom && (e.title.trim()||text(e))===value;
        });
        check(items.length<2,`${name} 运费模板重名：${value}`);
        if (items.length) { option=items[0]; break; }
        if (holder.scrollTop+holder.clientHeight>=holder.scrollHeight-1) {
          if (!bottomSince) bottomSince=Date.now();
          if (Date.now()-bottomSince>1800) break;
          continue;
        }
        bottomSince=0;
        holder.scrollTop+=Math.max(1,Math.floor(holder.clientHeight*0.6));
      }
      check(option,`${name} 找不到同名运费模板：${value}`);
      check(!option.classList.contains('ant-select-item-option-disabled'),'运费模板已禁用：'+value);
      click(option);
      await wait(()=>selected(entry),name+' 运费模板回读不一致：'+value);
    }
    check(freight.every(selected),'运费模板已变化');
    return freight.map(f=>f.name+'：'+f.value).join('；');
  }
  const chartFields=()=>find(root,'input[id^="douyin_sizeSetting_detailList_"][id$="_罩杯"]');
  const chartField=size=>unique(chartFields().filter(i=>text(i.closest('tr')?.cells[0])===size));
  const tags=size=>[...chartField(size).closest('.ant-select').querySelectorAll('.ant-select-selection-item')]
    .map(e=>text(e.querySelector('.ant-select-selection-item-content')||e)).filter(Boolean);
  async function panel(size) {
    const input=chartField(size);
    check(input,'未找到唯一尺码：'+size);
    await open(input);
    return wait(()=>expanded(input) && unique(find(document,'[class*="bar-cup-input-index-drowdown"]')
      .filter(e=>!e.closest('.ant-select-dropdown-hidden'))),size+' 罩杯列表未打开');
  }
  function box(menu,value) {
    const matches=find(menu,'label').filter(el=>text(el)===value);
    check(matches.length<=1,'罩杯列表存在重复项：'+value);
    return matches[0]?.querySelector('input[type=checkbox]');
  }
  async function locate(size,value) {
    let menu=await panel(size);
    await wait(()=>find(menu,'label.ant-checkbox-wrapper').length,'罩杯列表为空');
    if (box(menu,value)) return box(menu,value);
    const groups=e=>[...e.querySelector('[class*="bar-cup-input-index-groups"]').children];
    const names=groups(menu).map(text);
    check(names.includes('国际标准') && names.includes('美码标准'),'罩杯标准列表不完整');
    for (const name of names) {
      const current=()=>groups(menu).find(e=>text(e)===name);
      if (!current().className.includes('groupActive')) {
        click(current());
        await wait(()=>current()?.className.includes('groupActive'),'无法切换'+name);
        await sleep(220);
      }
      if (box(menu,value)) return box(menu,value);
    }
    const custom=unique(find(menu,'input[placeholder*="自定义罩杯"]'));
    check(custom && (!custom.value || custom.value===value),'请核对自定义罩杯输入框：'+value);
    type(custom,value);
    const add=await wait(()=>unique(find(custom.closest('form'),'button').filter(b=>!b.disabled && text(b).replace(/\s/g,'')==='添加')),'未找到添加罩杯按钮');
    check(custom.value===value,'自定义罩杯输入不一致');
    click(add);
    await sleep(350);
    menu=await panel(size);
    return wait(()=>box(menu,value),`${size} 添加后列表中未出现 ${value}`);
  }
  async function fillCups() {
    check(cups.length===sizes.length && cups.length,'罩杯映射不完整');
    for (const {size,targets} of cups) {
      check(tags(size).every(v=>targets.includes(v)),size+' 已有其他罩杯，请核对');
      for (const value of targets) {
        if (tags(size).includes(value)) continue;
        const checkbox=await locate(size,value);
        if (!checkbox.checked) {
          reveal(checkbox.closest('label'));
          click(checkbox);
        }
        await wait(()=>tags(size).includes(value),`${size} 未选中 ${value}`);
      }
      const input=chartField(size);
      if (expanded(input)) toggle(input);
      await wait(()=>!expanded(chartField(size)),size+' 罩杯选择框未关闭');
    }
    await sleep(300);
    for (const {size,targets} of cups) {
      const actual=tags(size);
      check(actual.length===targets.length && targets.every(v=>actual.includes(v)),`${size} 罩杯回读不一致：${actual.join('、')}`);
    }
    return cups.map(c=>c.size+'：'+c.targets.join('、')).join('；');
  }
  async function publishDraft() {
    const drawer=root.closest('#goodsReleaseDrawer.ant-drawer-open');
    const compact=e=>text(e)?.replace(/\s/g,'');
    const dialogs=()=>find(document,'.ant-modal,[role="dialog"]').filter(e=>!e.contains(root) && !e.parentElement.closest('.ant-modal'));
    const draft=()=>unique(find(root,'input[name="saleType"][type="radio"]:checked'));
    function checkDraft() {
      const choice=draft();
      check(choice?.value==='1' && compact(choice.closest('label'))==='放入草稿箱','未确认放入草稿箱，停止发布');
    }
    await section('上架设置');
    checkDraft();
    const receipts=()=>find(document,'[class*="release-success-modal-index-count"]');
    check(!receipts().length,'页面已有上次发布结果，请先核对');
    check(!dialogs().length,'已有弹窗，请先核对，未点击发布');
    const button=unique(find(drawer,'button.ant-btn-primary').filter(b=>compact(b)==='发布'));
    check(button && !button.disabled && !button.classList.contains('ant-btn-loading') && button.getAttribute('aria-disabled')!=='true','发布按钮不唯一、不可用或正在提交');
    check(!drawer.dataset.canvasSubmitted,'本页面已点击发布，请先核对草稿箱，避免重复提交');
    guard();
    drawer.dataset.canvasSubmitted=number;
    click(button);
    let confirmed=false, until=Date.now()+seconds*1000;
    while (Date.now()<until) {
      await sleep(150);
      const counts=receipts();
      check(counts.length<=1,'出现多个发布结果，无法确认本次回执');
      if (counts.length) {
        const area=counts[0].closest('[class*="release-success-modal-index-result"]');
        const match=/总数[:：](\d+)款?成功[:：](\d+)款?/.exec(compact(counts[0]));
        if (area && compact(area).includes('上架完成') && match && Number(match[1])>0) {
          const token=String(Date.now());
          drawer.dataset.canvasSubmitted=token;
          counts[0].dataset.canvasReceipt=token;
          return {total:Number(match[1]), success:Number(match[2]), token};
        }
        continue;
      }
      const modals=dialogs();
      if (modals.length) {
        const modal=unique(modals);
        if (modal?.querySelector('[class*="release-success-modal-index-"]') || compact(modal||document.body).includes('上架完成')) continue;
        if (confirmed && modal===confirmed) continue;
        const message=modal?.querySelector('.ant-modal-confirm-content,.ant-modal-body');
        check(!confirmed && message && /^当前商品库存为0[，,]铺货到平台后可能导致下架[，,]请修改[。.]?$/.test(compact(message)), '发布出现其他提示，请人工核对');
        const next=unique(find(modal,'button').filter(b=>['继续','确定'].includes(compact(b))));
        check(next && !next.classList.contains('ant-btn-loading'),'未找到唯一的零库存确认按钮');
        checkDraft();
        click(next);
        confirmed=modal;
        until=Date.now()+seconds*1000;
        continue;
      }
      const error=find(document,'.ant-message-error,.ant-notification-notice-error')[0] || find(root,'.ant-form-item-explain-error')[0];
      check(!error,'发布提示：'+text(error));
    }
    return {timedOut:true};
  }
  // 回写完成后，发布抽屉可能已关闭，只处理先前标记的结果窗口。
  async function finishReceipt({token,total,success}) {
    const compact=e=>text(e).replace(/\s/g,'');
    const modalOf=e=>e.closest('.ant-modal,[role="dialog"]');
    const dialogs=()=>[...new Set(find(document,'.ant-modal,[role="dialog"]').map(e=>e.closest('.ant-modal')||e))]
      .filter(e=>!e.contains(root));
    const count=unique(find(document,'[data-canvas-receipt]').filter(e=>e.dataset.canvasReceipt===token));
    const result=count && modalOf(count);
    const match=count && /总数[:：](\d+)款?成功[:：](\d+)款?/.exec(compact(count));
    check(result && compact(result).includes('上架完成') && match && Number(match[1])===total && Number(match[2])===success,'上架回执已变化');
    function press(modal,names) {
      const button=unique(find(modal,'button').filter(b=>names.includes(compact(b))));
      check(button && !button.disabled && !button.classList.contains('ant-btn-loading') && button.getAttribute('aria-disabled')!=='true','无法唯一定位可用的'+names[0]+'按钮');
      button.click();
    }
    press(result,['确认','确定']);
    function release() {
      const prior=document.querySelector('#goodsReleaseDrawer');
      if (prior?.dataset.canvasSubmitted===token) delete prior.dataset.canvasSubmitted;
    }
    const end=Date.now()+5000;
    let cancelled=null;
    while (Date.now()<end) {
      await sleep(150);
      const active=dialogs();
      if (!active.length && cancelled) break;
      if (!active.length || active.length!==1 || cancelled) continue;
      const modal=active[0], message=compact(modal);
      if (message.includes('该店铺商品在系统中已存在对应平台资料') &&
          message.includes('更新已存在平台资料') && message.includes('新建平台资料')) {
        press(modal,['取消']);
        cancelled=modal;
      }
    }
    check(!dialogs().length,'仍有弹窗，请人工核对');
    release();
    return cancelled?'已确认回执，已取消平台资料操作':'已确认回执，未出现平台资料提示';
  }
  try {
    if (action==='finish_receipt') return {output:await finishReceipt(JSON.parse(data))};
    guard();
    if (action==='jst_publish_draft') return {receipt:await publishDraft()};
    if (action==='jst_freight') return {output:await chooseFreight()};
    if (action==='jst_draft') {
      await radio(await section('上架设置'),'放入草稿箱');
      return {output:'已选放入草稿箱，未提交'};
    }
    const area=await section('尺码表');
    await radio(area,'商品尺码表');
    await wait(()=>sizes.length && chartFields().length===sizes.length && sizes.every(chartField),'商品尺码表与锁定尺码不一致',12000);
    if (action==='jst_chart') return {output:'商品尺码表：'+sizes.join('、')};
    return {output:await fillCups()};
  } catch (error) { return {error:error.message}; }
})(arguments[0],arguments[1],arguments[2],arguments[3]);
