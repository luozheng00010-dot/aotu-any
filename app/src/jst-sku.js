// 仅向页面传递货号和规格值，不传本地目录、商家编码或价格。
const [number, phase, spec, index, payload] = arguments;
const all = (e, css) => [...e.querySelectorAll(css)];
const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
const fail = error => ({error});
const roots = all(document,'#goodsReleaseDrawer.ant-drawer-open #douyin').filter(visible);
if (roots.length !== 1) return fail('未找到唯一的抖音发布页');
const root = roots[0];
const codes = all(root,'#douyin_newProductFormat [class*="categoryPropertyContainer"]')
  .filter(e => (e.querySelector('span') || e).textContent.trim() === '货号')
  .map(e => e.closest('.ant-form-item')?.querySelector('input.ant-input')?.value.trim());
if (!number || codes.length !== 1 || codes[0] !== number) return fail('页面货号与锁定商品不符');
const groups = all(root,'[class*="sku-item-index-skuItemWrap"]').filter(e => visible(e) &&
  all(e,'textarea[placeholder="请输入"]').some(t=>t.value.trim() === spec));
if (groups.length !== 1) return fail(spec+'规格区缺失或重复');
const group = groups[0];
const fields = all(group,'[id^="douyin_goodsSku_"][id$="_name"] textarea[placeholder="请输入或选择"]')
  .filter(e=>/^douyin_goodsSku_\d+_value_\d+_name$/.test(e.closest('[id^="douyin_goodsSku_"]').id));
const rows = fields.map(t=>t.closest('li'));
if (!fields.length || rows.includes(null) || new Set(rows).size !== rows.length) return fail(spec+'规格值行无法唯一定位');
const values = fields.map(t=>t.value.trim());
const busy = all(group,'.ant-spin-spinning,[aria-busy=true],.ant-progress').some(visible);
const preview = '.antd-pro-components-uploader-preview-container';
const file = '.antd-pro-components-uploader-btn-container input[type=file]:not(:disabled)';
const boxes = rows.map(r=>all(r,preview));
const images = boxes.map((list,i)=>{
  if (!list.length) return all(rows[i],file).length === 1 ? 'empty' : 'unknown';
  const img = list[0].querySelector('img');
  if (list.length !== 1) return 'unknown';
  return img?.complete && img.naturalWidth && !img.src.startsWith('blob:') ? 'ready' : 'loading';
});
if (phase === 'state') return {values,images,busy};
if (busy) return fail(spec+'正在加载');
if (phase === 'add' && index === fields.length) {
  const add = all(group,'button').filter(b=>b.textContent.trim()==='添加规格值' && visible(b) && !b.disabled);
  if (add.length !== 1) return fail('无法添加'+spec);
  add[0].click();
  return {ok:true};
}
const field = fields[index];
if (!field) return fail('规格行已变化');
if (phase === 'fill') {
  if (!visible(field) || field.disabled || field.readOnly) return fail(spec+'不可编辑');
  field.scrollIntoView({block:'nearest'});
  field.focus();
  field.select();
  if (!field.isConnected || document.activeElement !== field) return fail('无法聚焦'+spec);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,payload);
  field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste',data:payload}));
  field.dispatchEvent(new Event('change',{bubbles:true}));
  field.blur();
  return {ok:true};
}
if (spec !== '颜色分类' || values[index] !== payload) return fail('颜色行已改变');
if (phase === 'delete' && boxes[index].length === 1) {
  const box = boxes[index][0];
  box.scrollIntoView({block:'nearest'});
  box.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,view:window}));
  const buttons = all(box,'.antd-pro-components-uploader-preview-delete [aria-label="close-circle"]');
  if (!box.isConnected || buttons.length !== 1) return fail('无法定位颜色图删除按钮');
  buttons[0].click();
  return {ok:true};
}
if (phase === 'upload' && images[index] === 'empty' && values.filter(v=>v===payload).length === 1)
  return rows[index].querySelector(file);
return fail('颜色图状态不符：'+payload);
