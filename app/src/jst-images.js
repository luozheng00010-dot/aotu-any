// 在商品管理子页面内执行。每次操作都重新定位，避免持有重绘前的图片槽。
const [label, number, phase, expected] = arguments;
const all = (root, selector) => [...root.querySelectorAll(selector)];
const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
const roots = all(document,'#goodsReleaseDrawer.ant-drawer-open #douyin').filter(visible);
if (roots.length !== 1) return {error:'未找到唯一的抖音发布页'};
const root = roots[0];
const numbers = all(root,'#douyin_newProductFormat [class*="categoryPropertyContainer"]')
  .filter(e => (e.querySelector('span') || e).textContent.trim() === '货号')
  .map(e => e.closest('.ant-form-item')?.querySelector('input.ant-input')?.value.trim());
if (!number || numbers.length !== 1 || numbers[0] !== number) return {error:'页面货号和锁定行不符或无法核对'};
const ids = {'主图':'douyin_mainSpareImage','3:4主图':'douyin_mainImageThreeFour',
             '白底图':'douyin_whiteGroundImage','商品详情':'douyin_description'};
const labels = all(root,'label[for]').filter(e => label === '水洗标/吊牌图'
  ? /^douyin_newProductFormat_\d+_pics$/.test(e.htmlFor) && e.textContent.trim() === label
  : e.htmlFor === ids[label] && e.textContent.trim().startsWith(label));
if (labels.length !== 1) return {error:'图片标签缺失或重复'};
const areas = all(root,'#'+labels[0].htmlFor).filter(visible);
if (areas.length !== 1) return {error:'图片区域缺失或重复'};
const area = areas[0];
const boxes = all(area,'.antd-pro-components-uploader-preview-container');
const busy = all(area,'.ant-spin-spinning,.ant-progress,[aria-busy=true],[class*="uploader-uploading"]').some(visible);
if (phase === 'state') {
  const ready = boxes.every(box => {
    const img = box.querySelector('img');
    return img && img.complete && img.naturalWidth > 0 && !img.src.startsWith('blob:');
  });
  return {count:boxes.length,busy,ready};
}
if (boxes.length !== expected || busy) return {error:'图片数量或上传状态已改变'};
if (phase === 'delete' && ['主图','商品详情'].includes(label) && boxes.length) {
  const box = boxes.at(-1);
  const controls = all(box,'.antd-pro-components-uploader-preview-delete [aria-label="close-circle"]');
  if (controls.length !== 1) return {error:'未找到唯一的缩略图删除按钮'};
  box.scrollIntoView({block:'nearest'});
  box.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,view:window}));
  if (!box.isConnected) return {error:'缩略图已变化'};
  controls[0].click();
  return {ok:true};
}
if (phase === 'input') {
  const inputs = all(area,'.antd-pro-components-uploader-btn-container input[type=file]:not(:disabled)');
  if (!inputs.length || (label !== '主图' && inputs.length !== 1)) return {error:'本地上传框缺失或重复'};
  return inputs[0];
}
return {error:'不支持的图片操作'};
