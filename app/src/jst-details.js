// 虚拟列表会复用节点。行号只用于辨认滚动重叠，业务匹配只用颜色和尺码。
return (async (number, data, seconds) => {
  const deadline = Date.now() + seconds * 1000;
  const all = (root, css) => [...root.querySelectorAll(css)];
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pair = (color,size) => JSON.stringify([color,size]);
  const wanted = new Map();
  let body, originalTop;
  try {
    for (const record of JSON.parse(data)) {
      const key = pair(record.颜色,record.尺码);
      check(!wanted.has(key), '表格规格重复：'+key);
      wanted.set(key, {price:record.价格,itemNo:record.商家编码,quantity:'0'});
    }
    check(wanted.size, '没有可填写的规格');
    const roots = all(document,'#goodsReleaseDrawer.ant-drawer-open #douyin').filter(visible);
    check(roots.length===1,'未找到唯一的抖音发布页');
    const root = roots[0];
    // 外层发布抽屉按视区挂载明细，不能在颜色图位置原地等待。
    const drawer = root.closest('.ant-drawer-body');
    let direction = 1, started = false;
    function revealDetails() {
      const label = all(root,'label').find(e=>visible(e) && e.textContent.trim()==='规格明细');
      const anchor = label || all(root,'#douyin_goodsSkuDetail').find(visible);
      if (anchor) {
        anchor.scrollIntoView({block:'start',inline:'nearest',behavior:'instant'});
        return;
      }
      if (!drawer) return;
      const lastSpec = all(root,'[class*="sku-item-index-skuItemWrap"]').filter(visible).at(-1);
      if (!started && lastSpec) lastSpec.scrollIntoView({block:'start',behavior:'instant'});
      started = true;
      if (drawer.scrollTop+drawer.clientHeight>=drawer.scrollHeight-1) direction=-1;
      if (drawer.scrollTop<=1) direction=1;
      drawer.scrollTop += direction*Math.max(1,Math.floor(drawer.clientHeight*0.45));
    }
    let table, candidate, since, signature, reason;
    const readyBy = Math.min(deadline,Date.now()+25000);
    while (Date.now()<readyBy) {
      revealDetails();
      await sleep(100);
      const tables = all(root,'#douyin_goodsSkuDetail.ant-table').filter(visible);
      const pane = tables.length===1 && tables[0].querySelector('.ant-table-body');
      const labels = pane && all(tables[0],'th').map(e=>e.textContent.trim());
      const rendered = pane && all(pane,'[class*="virtual-table-index-trWrap"]').filter(visible);
      if (!tables.length) reason = '明细表尚未出现';
      else if (tables.length>1) reason = `有 ${tables.length} 张可见明细表`;
      else if (!pane?.clientHeight || !visible(pane)) reason = '明细滚动区尚未显示';
      else if (!['颜色分类','尺码大小','单价','商家编码','库存'].every(name=>labels.some(h=>h.startsWith(name)))) reason = '明细表头不完整';
      else if (!rendered.length || !rendered.every(row=>['price','itemNo','quantity'].every(field=>
        all(row,`input[id^="douyin_goodsSkuDetail_"][id$="_${field}"]`).some(el=>visible(el)&&!el.disabled&&!el.readOnly)))) reason = '明细行尚不可编辑';
      else {
        const next = JSON.stringify([labels,rendered.map(row=>row.querySelector('input[id$="_price"]').id)]);
        if (candidate!==pane || signature!==next) {
          candidate=pane; signature=next; since=Date.now();
        } else if (Date.now()-since>=600) {
          table=tables[0]; body=pane; break;
        }
        reason = '明细表仍在重绘';
        await sleep(150);
        continue;
      }
      candidate=null;
      await sleep(150);
    }
    check(body,'等待规格明细超时：'+reason);
    body.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    originalTop = body.scrollTop;
    function guard() {
      check(Date.now()<deadline,'规格明细操作超时');
      check(body.isConnected && visible(body) && root.closest('#goodsReleaseDrawer.ant-drawer-open'),'规格明细页面已变化');
      const codes = all(root,'#douyin_newProductFormat [class*="categoryPropertyContainer"]')
        .filter(e=>(e.querySelector('span')||e).textContent.trim()==='货号')
        .map(e=>e.closest('.ant-form-item')?.querySelector('input.ant-input')?.value.trim());
      check(number && codes.length===1 && codes[0]===number,'页面货号与锁定商品不符');
    }
    const headers = all(table,'th').map(e=>e.textContent.trim());
    function column(name) {
      const cols = headers.map((h,i)=>h.startsWith(name)?i:-1).filter(i=>i>=0);
      check(cols.length===1,'无法定位列：'+name);
      return cols[0];
    }
    const color = column('颜色分类'), size = column('尺码大小');
    const columns = {price:column('单价'),itemNo:column('商家编码'),quantity:column('库存')};
    function read(row) {
      const cells = row.children;
      const key = pair(cells[color]?.textContent.trim(),cells[size]?.textContent.trim());
      check(wanted.has(key),'未找到对应的表格规格：'+key);
      const fields = {};
      let id;
      for (const [field,col] of Object.entries(columns)) {
        const inputs = all(cells[col],`input[id^="douyin_goodsSkuDetail_"][id$="_${field}"]`).filter(visible);
        const el = inputs[0];
        check(inputs.length===1 && !el.disabled && !el.readOnly, key+' 无法编辑'+headers[col].slice(0,4));
        const match = /^douyin_goodsSkuDetail_(\d+)_/.exec(el.id);
        check(match && (id===undefined || id===match[1]),key+' 输入框行号不一致');
        id = match[1];
        fields[field] = el;
      }
      return {key,id,fields};
    }
    // 虚拟表格还会预渲染屏外行，必须滚到对应位置再操作。
    const rows = () => {
      const viewport = body.getBoundingClientRect();
      return all(body,'[class*="virtual-table-index-trWrap"]').filter(row=>{
        const rect = row.getBoundingClientRect();
        return visible(row) && rect.bottom>viewport.top && rect.top<viewport.top+body.clientHeight;
      }).map(read);
    };
    const matches = (field,v,target) => field==='itemNo' ? v===target :
      /^\d+(\.\d+)?$/.test(v) && Number(v)===Number(target);
    const plan = new Map();
    async function scan(phase) {
      const seen = new Map();
      let cursor = 0, pass = 0, bottomSince = 0;
      while (true) {
        body.scrollTo({top:cursor,behavior:'instant'});
        await sleep(200);
        guard();
        const top = body.scrollTop;
        const batch = rows();
        if (!batch.length) {
          if (!bottomSince) bottomSince=Date.now();
          if (Date.now()-bottomSince>1500) {
            check(++pass<3,'小表格滚动后没有加载规格行');
            cursor=0; bottomSince=0;
          }
          continue;
        }
        const ids = new Set();
        for (const {id,key} of batch) {
          check(!ids.has(id),'行号重复：'+key);
          ids.add(id);
          if (phase==='plan' && !plan.has(id)) {
            check(!seen.has(key),'页面规格重复：'+key);
            plan.set(id,key);
          }
          check(plan.get(id)===key,'规格顺序已改变：'+key);
          if (seen.has(key)) continue;
          if (phase==='plan') { seen.set(key,id); continue; }
          let complete = true;
          for (const [name,target] of Object.entries(wanted.get(key))) {
            guard();
            const current = rows().find(r=>r.id===id);
            if (!current) { complete = false; break; } // 焦点移动时虚拟行可能被卸载，下一轮补读。
            check(current?.key===key,'规格行已变化：'+key);
            const el = current.fields[name];
            if (matches(name,el.value,target)) continue;
            check(phase==='write',key+' '+headers[columns[name]].slice(0,4)+'回读不一致');
            el.focus({preventScroll:true});
            check(el.isConnected && document.activeElement===el && read(el.closest('[class*="virtual-table-index-trWrap"]')).key===key,'规格框已变化：'+key);
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,target);
            el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:target}));
            el.dispatchEvent(new Event('change',{bubbles:true}));
            el.blur();
            await sleep(80);
          }
          if (complete) seen.set(key,id);
        }
        // 输入可能改变滚动位置，不能用写完后的 scrollTop 判断刚读的批次已是最后一屏。
        const end = Math.max(0,body.scrollHeight-body.clientHeight);
        if (top < end-1) {
          cursor = Math.min(end,top+Math.max(1,Math.floor(body.clientHeight*0.6)));
          bottomSince = 0;
          continue;
        }
        cursor = end;
        if (!bottomSince) { bottomSince = Date.now(); continue; }
        if (seen.size === wanted.size) return;
        if (Date.now()-bottomSince < 1500) continue;
        if (++pass >= 3) break;
        cursor = 0;
        bottomSince = 0;
      }
      for (const key of wanted.keys()) check(seen.has(key),`页面缺少规格：${key}（重扫后读到 ${seen.size}/${wanted.size} 行），请核对加载状态和筛选条件`);
    }
    await scan('plan');
    await scan('write');
    await sleep(400);
    await scan('verify');
    return {count:wanted.size};
  } catch (error) { return {error:error.message}; }
  finally { if (body && originalTop!==undefined) body.scrollTop=originalTop; }
})(arguments[0],arguments[1],arguments[2]);
