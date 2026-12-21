// DSH 0.3.0-rc.3 / dsh-attachment-local 默认图片限制。主进程和界面共用。
(() => {
  'use strict';
  const maxCount = 20, maxBytes = 50 * 1024 ** 2, totalBytes = 200 * 1024 ** 2;
  const types = ['image/png','image/jpeg','image/webp','image/gif'];
  function check(files) {
    if (!Array.isArray(files) || files.length > maxCount) throw Error(`每条消息最多添加 ${maxCount} 张图片`);
    let total = 0;
    for (const {type,size} of files) {
      if (!types.includes(type)) throw Error('图片仅支持 PNG、JPEG、WebP 和 GIF');
      if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) throw Error('单张图片不能为空或超过 50 MiB');
      total += size;
    }
    if (total > totalBytes) throw Error('每条消息的图片合计不能超过 200 MiB');
  }
  function format(bytes) {
    const prefix = String.fromCharCode(...bytes.subarray(0,12));
    if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
    if (prefix.startsWith('\xff\xd8\xff')) return 'image/jpeg';
    if (/^GIF8[79]a/.test(prefix)) return 'image/gif';
    if (prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP') return 'image/webp';
    throw Error('图片文件损坏或格式不受支持');
  }
  const api = {check,format,types,maxCount};
  if (typeof module !== 'undefined') module.exports = api;
  if (typeof window !== 'undefined') window.AiImages = api;
})();
