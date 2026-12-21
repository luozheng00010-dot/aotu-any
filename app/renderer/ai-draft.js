// AI 只产生编辑建议。主进程预检与画布预览使用同一个纯函数，不调用执行器。
(function () {
  'use strict';

  // 新增的动作（包括组合动作）须先审核，不能仅凭出现在动作库中获得权限。
  const editable = new Set([
    'web_open', 'web_attach', 'web_select_page', 'web_click', 'web_hover', 'web_input',
    'web_blur_click', 'web_text', 'web_wait_ele', 'web_exists', 'excel_read',
    'list_unique', 'list_count', 'list_extract_col', 'list_filter', 'list_index', 'list_lookup',
    'data_read_product', 'data_read_skus', 'data_get_field', 'data_dedup', 'text_split',
    'wait', 'set_variable', 'loop_start', 'loop_end', 'loop_break', 'if_start', 'if_else', 'if_end'
  ]);
  const fields = {
    insert: ['op', 'action', 'after', 'params'], update: ['op', 'step', 'params'],
    move: ['op', 'step', 'after'], delete: ['op', 'step']
  };
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const blank = value => value == null || String(value).trim() === '';
  const canEdit = meta => editable.has(meta?.id) && !meta.combo;
  const position = after => after === 0 ? '流程开头' : `原第 ${after} 步之后`;

  function schema(meta) {
    const params = new Map((meta.params || []).map(p => [p.name, p]));
    if (meta.id.startsWith('web_') && params.has('selector')) {
      params.set('__elemName__', { name: '__elemName__', label: '元素备注', type: 'text' });
    }
    return params;
  }

  function defaults(meta) {
    const params = {};
    for (const p of meta.params || []) {
      if (p.type === 'checkbox') params[p.name] = p.default === true;
      else if (p.type === 'select') params[p.name] = p.default ?? p.options?.[0]?.[0] ?? '';
      else params[p.name] = p.default ?? '';
    }
    if (meta.id === 'web_attach') params.port = '19753';
    return params;
  }

  // 只有数值型文本框兼容 JSON 数字；例如选择器、变量名必须明确给出字符串。
  const numericFields = new Set(['seconds', 'timeout', 'settle', 'times', 'port', 'index', 'row',
    'start_row', 'end_row', 'col', 'cond1_col', 'cond2_col', 'out_col']);
  function normalize(field, value) {
    const name = field.label || field.name;
    if (field.type === 'checkbox') {
      if (typeof value !== 'boolean') throw new Error(`「${name}」必须是布尔值`);
      return value;
    }
    if (field.type === 'select') {
      if (!field.options?.some(([key]) => key === value)) throw new Error(`「${name}」选项无效`);
      return value;
    }
    if (Number.isFinite(value) && numericFields.has(field.name)) return String(value);
    if (typeof value !== 'string' || value.includes('\0')) throw new Error(`「${name}」必须是文本`);
    return value;
  }

  function validateParams(meta, params, defs) {
    const id = meta.id;
    const name = key => defs.get(key)?.label || key;
    function requireValues(...keys) {
      for (const key of keys) if (blank(params[key])) throw new Error(`请填写「${name(key)}」`);
    }
    function number(key, min, max, integer = false) {
      const text = String(params[key]).trim();
      if (/^\{\{(?:last|i|\s*var:[A-Za-z0-9_\u4e00-\u9fff]+\s*)\}\}$/.test(text)) return;
      const n = Number(text);
      if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(text) || n < min || n > max || (integer && !Number.isSafeInteger(n))) {
        throw new Error(`「${name(key)}」应为 ${min} 到 ${max} 的${integer ? '整数' : '数值'}`);
      }
    }
    for (const field of defs.values()) {
      if (field.required) requireValues(field.name);
      if (own(params, field.name)) normalize(field, params[field.name]);
    }
    if (id === 'web_open') {
      if (!blank(params.user_profile)) throw new Error('AI 不可指定浏览器配置目录');
      const url = String(params.url || '').trim();
      if (url) {
        let parsed;
        try { parsed = new URL(url); } catch (_) { /* 统一返回中文错误 */ }
        if (!parsed || !/^https?:\/\//.test(url) || parsed.username || parsed.password || url.includes('{{')) {
          throw new Error('只允许打开不含账号、密码或动态引用的 HTTP(S) 网址');
        }
      }
    }
    if (id === 'web_attach' && (String(params.port) !== '19753' || params.preset === 'app')) {
      throw new Error('AI 只可附加本机重构版浏览器（19753）');
    }
    if (id === 'web_select_page') requireValues('keyword');
    if (defs.has('selector') && id !== 'web_blur_click') requireValues('selector');
    if (id === 'web_input') requireValues('text');
    if (id === 'web_click' && params.verify_click === 'visible') requireValues('verify_css');
    if (!blank(params.timeout)) number('timeout', 0, 3600);
    if (!blank(params.settle)) number('settle', 0, 3600);
    if (id === 'wait') number('seconds', 0, 3600);
    if (id === 'loop_start' && params.mode !== 'list') number('times', 1, Number.MAX_SAFE_INTEGER, true);
    if (id === 'set_variable') requireValues('name');
    if (id === 'data_get_field') requireValues('field');
    if (id === 'data_read_product' || id === 'data_read_skus') requireValues('product_no');
    if (id === 'text_split' && params.by === 'custom' && !params.sep) throw new Error('请填写自定义分隔符');
    if (id === 'excel_read') {
      const ranges = { cell: ['cell'], row: ['row'], column: ['col'], area: ['start_col', 'start_row', 'end_col', 'end_row'], all: [] };
      const keys = ranges[params.range];
      requireValues(...keys);
      for (const key of keys) if (key.endsWith('row')) number(key, 1, 1048576, true);
    }
    if (id === 'list_index') {
      number('index', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, true);
      if (Number(params.index) === 0) throw new Error('列表序号不能为 0');
    }
    if (id === 'list_filter' || id === 'list_extract_col') number('col', 1, Number.MAX_SAFE_INTEGER, true);
    if (id === 'list_lookup') {
      if (blank(params.cond1_col) && blank(params.cond2_col)) throw new Error('至少需要一个条件列号');
      for (const key of ['cond1_col', 'cond2_col', 'out_col']) {
        if (!blank(params[key])) number(key, 1, Number.MAX_SAFE_INTEGER, true);
      }
    }
  }

  function validateStructure(blocks) {
    const stack = [];
    blocks.forEach(({ action }, index) => {
      const top = stack[stack.length - 1];
      const step = index + 1;
      if (action === 'if_start' || action === 'loop_start') stack.push({ action, step });
      if (action === 'if_else') {
        if (top?.action !== 'if_start' || top.hasElse) throw new Error(`第 ${step} 步「否则」缺少对应条件或重复出现`);
        top.hasElse = true;
      }
      if (action === 'loop_break' && !stack.some(item => item.action === 'loop_start')) {
        throw new Error(`第 ${step} 步「跳出循环」必须位于循环内`);
      }
      if (action === 'if_end' || action === 'loop_end') {
        if (top?.action !== action.replace('_end', '_start')) throw new Error(`第 ${step} 步的条件或循环未正确配对`);
        stack.pop();
      }
    });
    if (stack.length) throw new Error(`第 ${stack[stack.length - 1].step} 步的条件或循环未闭合`);
  }

  // 执行器会把变量和上一步输出替换进旧脚本。冻结脚本的上游和所在循环，防止间接改写。
  function protectedPrefix(blocks) {
    let end = 0, depth = 0, protectLoop = false;
    blocks.forEach(({ action, params }, index) => {
      if (action === 'loop_start') depth++;
      if (action === 'web_js' && /\{\{(?:last|i|\s*var:[A-Za-z0-9_\u4e00-\u9fff]+\s*)\}\}/.test(params?.script)) {
        end = index + 1;
        protectLoop = depth > 0;
      }
      if (action === 'loop_end' && --depth === 0 && protectLoop) {
        end = index + 1;
        protectLoop = false;
      }
    });
    return protectLoop ? blocks.length : end;
  }

  function display(field, value) {
    if (value === '' || value == null) return '（空）';
    if (typeof value === 'boolean') return value ? '是' : '否';
    const option = field.options?.find(([key]) => key === value);
    return option ? option[1] : JSON.stringify(String(value));
  }

  function plan(blocks, actions, ops) {
    if (![blocks, actions, ops].every(Array.isArray)) throw new Error('步骤、动作库和操作列表必须是数组');
    const library = new Map(actions.map(meta => [meta.id, meta]));
    const uids = new Set();
    for (const block of blocks) {
      if (!library.has(block?.action)) throw new Error(`原流程含未知动作「${block?.action}」`);
      if (block.uid && uids.has(block.uid)) throw new Error('原流程含重复的步骤标识');
      if (block.uid) uids.add(block.uid);
    }
    let seed = 0;
    function newUid() {
      while (uids.has(`ae-ai-${++seed}`)) { /* 跳过包括本批删除在内的原步骤 */ }
      return `ae-ai-${seed}`;
    }
    const originals = typeof structuredClone === 'function' ? structuredClone(blocks) : JSON.parse(JSON.stringify(blocks));
    for (const block of originals) if (!block.uid) block.uid = newUid();
    const frozen = protectedPrefix(originals);
    // 每个 after 对应原始快照中的一个间隙。即使锚点步骤被移动或删除，该间隙也不会漂移。
    const gaps = Array.from({ length: blocks.length + 1 }, () => []);
    const moved = new Set(), deleted = new Set(), updated = new Set();
    const changes = [];
    function apply(op) {
      if (!isObject(op) || typeof op.op !== 'string' || !own(fields, op.op)) throw new Error('未知编辑操作');
      const { op: kind, step, after } = op;
      const keys = fields[kind];
      for (const key of Object.keys(op)) if (!keys.includes(key)) throw new Error(`操作含未知字段「${key}」`);
      if (keys.includes('step') && (!Number.isInteger(step) || step < 1 || step > blocks.length)) throw new Error('原步骤序号 step 无效');
      if (keys.includes('after') && (!Number.isInteger(after) || after < 0 || after > blocks.length)) throw new Error('插入位置 after 无效');
      const insert = kind === 'insert';
      const block = insert ? null : originals[step - 1];
      const meta = library.get(insert ? op.action : block.action);
      if (!meta) throw new Error(`未知动作「${op.action}」`);
      const title = `「${meta.label || meta.id}」`;
      if (!canEdit(meta)) throw new Error(`AI 不可编辑受限动作${title}`);
      if (step <= frozen || after < frozen) throw new Error('AI 不可改动原脚本的上游步骤或所在循环');
      if (deleted.has(step) || (kind === 'delete' && (moved.has(step) || updated.has(step)))) {
        throw new Error(`原第 ${step} 步的删除与其他操作冲突`);
      }
      const defs = schema(meta);
      if (kind === 'delete') {
        deleted.add(step);
        const removed = Object.entries(block.params || {})
          .filter(([key, value]) => defs.has(key) && !blank(value))
          .map(([key, value]) => `${defs.get(key).label || key}：${display(defs.get(key), value)}`);
        changes.push({ kind, label: `删除原第 ${step} 步${title}`, detail: removed.join('，') || '应用后移除此步骤' });
        return;
      }
      const params = { ...defaults(meta), ...block?.params };
      if (kind === 'move') {
        if (step === after || moved.has(step)) throw new Error('不可移到自身之后或重复移动同一步骤');
        validateParams(meta, params, defs);
        moved.add(step);
        gaps[after].push(block);
        changes.push({ kind, label: `移动原第 ${step} 步${title}`, detail: `移至${position(after)}` });
        return;
      }
      const patch = insert && !own(op, 'params') ? {} : op.params;
      if (!isObject(patch) || (!insert && !Object.keys(patch).length)) throw new Error('params 必须是参数对象，更新时不能为空');
      const details = [];
      for (const [key, raw] of Object.entries(patch)) {
        const field = defs.get(key);
        if (!field || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error(`${title}含未知参数「${key}」`);
        const value = normalize(field, raw);
        if (!insert && params[key] !== value) {
          details.push(`${field.label || key}：${display(field, params[key])} → ${display(field, value)}`);
        }
        params[key] = value;
      }
      validateParams(meta, params, defs);
      if (insert) {
        const group = originals[after - 1]?.groupId;
        const groupId = group && originals[after]?.groupId === group ? group : null;
        gaps[after].push({ uid: newUid(), action: meta.id, label: meta.label || meta.id, params, groupId, status: 'idle', output: '' });
        for (const [key, value] of Object.entries(params)) {
          if (value !== '' && (value !== false || own(patch, key))) details.push(`${defs.get(key).label || key}：${display(defs.get(key), value)}`);
        }
        changes.push({ kind, label: `在${position(after)}插入${title}`, detail: details.join('，') || '无需参数' });
      } else if (details.length) {
        if (!own(patch, '__elemName__') && (params.selector !== block.params?.selector || params.by !== block.params?.by)) delete params.__elemName__;
        if (params.keyword !== block.params?.keyword || params.match_by !== block.params?.match_by) delete params.__pageName__;
        Object.assign(block, { params, status: 'idle', output: '' });
        updated.add(step);
        changes.push({ kind, label: `修改原第 ${step} 步${title}`, detail: details.join('，') });
      }
    }
    for (const [index, op] of ops.entries()) {
      try { apply(op); } catch (error) { throw new Error(`第 ${index + 1} 项建议：${error.message}`); }
    }
    const result = gaps[0].slice();
    originals.forEach((block, i) => {
      if (!moved.has(i + 1) && !deleted.has(i + 1)) result.push(block);
      for (const item of gaps[i + 1]) result.push(item);
    });
    validateStructure(result);
    return { blocks: result, changes };
  }

  const api = Object.freeze({ plan, canEdit });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.AiDraft = api;
})();
