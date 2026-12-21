'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = path.resolve(__dirname, '../renderer');
const modulePath = path.join(renderer, 'ai-draft.js');
const { plan, canEdit } = require(modulePath);

// 仅加载本地画布的动作声明，不执行渲染器启动与 IPC 代码。
const source = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
const definitions = source.match(/const AE_LIBRARY\s*=\s*(\[[\s\S]*?\n\]);/);
assert.ok(definitions, '未找到真实动作库');
const actions = vm.runInNewContext(definitions[1]);
const insert = (action, params = {}, after = 0) => ({ op: 'insert', action, params, after });
const update = (step, params) => ({ op: 'update', step, params });
const move = (step, after) => ({ op: 'move', step, after });
const remove = step => ({ op: 'delete', step });
const wait = (seconds, uid) => ({ uid, action: 'wait', label: '等待', params: { seconds: String(seconds) } });
const draft = (...ops) => plan([], actions, ops);

test('无 Node 全局对象时可作为浏览器脚本载入，预览与 Node 一致', () => {
  const context = { window: {}, URL };
  vm.runInNewContext(fs.readFileSync(modulePath, 'utf8'), context);
  const api = context.window.AiDraft;
  assert.equal(api.canEdit({ id: 'wait' }), true);
  const ops = [insert('web_open', { url: 'https://example.org' }), insert('wait')];
  assert.equal(JSON.stringify(api.plan([], actions, ops)), JSON.stringify(draft(...ops)));
});

test('批量操作按原编号定位，移动与插入共用原位置，保留 UID、分组和用户数据', () => {
  const original = [wait(1, 'ae-ai-1'), wait(2, 'two'), wait(3, 'three'), wait(4, 'four')];
  Object.assign(original[2], { groupId: 'g1', status: 'error', output: '上次结果' });
  original[3].extra = { nested: ['原值'] };
  const snapshot = structuredClone(original);
  const ops = [insert('wait', { seconds: 5 }), move(3, 0), insert('wait', { seconds: 6 }),
    update(3, { seconds: 7 }), remove(2), insert('wait', { seconds: 8 }, 2)];
  const { blocks, changes } = plan(original, actions, ops);
  assert.deepEqual(blocks.map(b => b.params.seconds), ['5', '7', '6', '1', '8', '4']);
  assert.equal(blocks[1].uid, 'three');
  assert.equal(blocks[1].groupId, 'g1');
  assert.equal(blocks[1].output, '');
  assert.equal(blocks[1].status, 'idle');
  assert.equal(new Set(blocks.map(b => b.uid)).size, blocks.length);
  assert.deepEqual(changes.map(c => c.kind), ops.map(o => o.op));
  assert.match(changes[3].label, /原第 3 步.*等待/);
  assert.match(changes[3].detail, /等待秒数.*3.*→.*7/);
  assert.match(changes[5].label, /原第 2 步之后/);
  blocks.at(-1).extra.nested.push('副本');
  assert.deepEqual(original, snapshot);
  assert.ok(plan([wait(1)], actions, []).blocks[0].uid);
});

test('采用画布默认值和定位备注，选择器变化时避免继续显示过期备注', () => {
  const { blocks } = draft(insert('web_attach'), insert('web_click', { selector: '#next', __elemName__: '下一页' }));
  assert.equal(blocks[0].params.port, '19753');
  assert.equal(blocks[1].params.by, 'css');
  assert.equal(blocks[1].params.timeout, '10');
  assert.equal(blocks[1].params.not_found_ok, false);
  assert.equal(blocks[1].params.__elemName__, '下一页');
  blocks[1].params.__retries__ = '2';
  const changed = plan(blocks, actions, [update(2, { selector: '#previous' })]);
  assert.equal(changed.blocks[1].params.__elemName__, undefined);
  assert.equal(changed.blocks[1].params.__retries__, '2');
  assert.match(changed.changes[0].detail, /#next.*#previous/);
});

test('拒绝错位、字段越权、原型属性和冲突操作，失败不影响原草稿', () => {
  const original = [wait(1, 'one'), wait(2, 'two')];
  const snapshot = structuredClone(original);
  for (const bad of [null, { op: 'constructor' }, { op: 'run' }, move(1, 1), remove(0), move(2, -1),
    remove(3), remove('2'), insert('wait', {}, 3), insert('wait', {}, 0.5), insert('missing'),
    { ...update(2, { seconds: '1' }), action: 'web_js' }, update(2, []), update(2, {}),
    update(2, { __retries__: '4' }), update(2, JSON.parse('{"__proto__":{"污染":true}}'))]) {
    assert.throws(() => plan(original, actions, [update(1, { seconds: 2 }), bad]), /第 2 项建议/);
  }
  for (const ops of [[remove(1), remove(1)], [remove(2), move(2, 0)], [move(2, 1), remove(2)],
    [update(1, { seconds: 2 }), remove(1)], [move(2, 1), move(2, 0)]]) {
    assert.throws(() => plan(original, actions, ops), /冲突|重复/);
  }
  assert.deepEqual(original, snapshot);
  assert.equal({}.污染, undefined);
});

test('检查必填、选项、布尔、数字、动态引用与条件参数', () => {
  for (const bad of [insert('wait', { seconds: -1 }), insert('wait', { seconds: '3601' }),
    insert('wait', { seconds: '1e999' }), insert('wait', { seconds: '{{无效}}' }),
    insert('set_variable', { name: ' ' }), insert('set_variable', { name: 'x', value: { invalid: 1 } }),
    insert('web_click'), insert('web_click', { selector: 'a', by: 'other' }),
    insert('web_click', { selector: 'a', verify_click: 'visible' }), insert('web_select_page'),
    insert('web_input', { selector: '#input' }), insert('web_wait_ele', { selector: '#a', settle: -1 }),
    insert('web_exists', { selector: 'a', stable: 'false' }), insert('excel_read', { range: 'area' }),
    insert('data_get_field'), insert('list_index', { index: 0 }), insert('text_split', { by: 'custom' })]) {
    assert.throws(() => draft(bad), /第 1 项建议/);
  }
  assert.doesNotThrow(() => draft(insert('wait', { seconds: '{{var:间隔}}' }), insert('list_index', { index: -1 }),
    insert('text_split', { by: 'custom', sep: ' ' }), insert('web_exists', { selector: 'a', stable: true })));
});

test('检查最终嵌套、重复否则、循环次数与循环外跳出', () => {
  const build = (...ids) => draft(...ids.map(id => insert(id)));
  for (const ids of [['if_else'], ['loop_break'], ['loop_start'], ['loop_end'], ['if_start', 'if_else', 'if_else', 'if_end'],
    ['if_start', 'loop_start', 'if_end', 'loop_end']]) assert.throws(() => build(...ids), /循环|条件|否则/);
  for (const times of [0, 1.5, '', 'abc']) assert.throws(() => draft(insert('loop_start', { times }), insert('loop_end')), /循环次数/);
  const { blocks } = draft(insert('loop_start', { mode: 'list', times: '' }), insert('if_start'), insert('loop_break'),
    insert('if_else'), insert('wait'), insert('if_end'), insert('loop_end'));
  assert.throws(() => plan(blocks, actions, [remove(7)]), /未闭合/);
  assert.throws(() => plan(blocks, actions, [move(3, 0)]), /循环内/);
});

test('拒绝受限动作的增删改移及浏览器配置越权，允许保留手工脚本', () => {
  for (const action of ['web_js', 'file_write', 'hotkey', 'web_upload', 'excel_save', 'combo_sku_color_upload']) {
    assert.equal(canEdit(actions.find(meta => meta.id === action)), false);
    const blocks = [{ uid: 'old', action, params: {} }];
    for (const op of [insert(action), move(1, 0), remove(1), update(1, { script: 'x' })]) {
      assert.throws(() => plan(blocks, actions, [op]), /受限动作/);
    }
  }
  assert.equal(canEdit({ id: 'future_script' }), false);
  for (const op of [insert('web_attach', { port: '9222' }), insert('web_attach', { preset: 'app' }),
    insert('web_open', { user_profile: 'custom' }), insert('web_open', { url: 'file:///example' }),
    insert('web_open', { url: 'javascript:void(0)' }), insert('web_open', { url: '{{last}}' })]) {
    assert.throws(() => draft(op), /第 1 项建议/);
  }
  const fixed = { uid: 'js', action: 'web_js', params: { script: 'return 1' } };
  assert.deepEqual(plan([fixed], actions, [insert('wait')]).blocks[1], fixed);
});

test('移动时校验原有端口、网址和参数类型，删除时展示旧值', () => {
  const original = [wait(2), { action: 'web_attach', params: { port: '9222' } }];
  assert.throws(() => plan(original, actions, [move(2, 0)]), /19753/);
  original[1] = { action: 'web_open', params: { url: 'file:///example' } };
  assert.throws(() => plan(original, actions, [move(2, 0)]), /HTTP/);
  assert.throws(() => draft(insert('web_click', { selector: 42 })), /文本/);
  assert.throws(() => draft(insert('set_variable', { name: 42 })), /文本/);
  assert.match(plan(original, actions, [remove(1)]).changes[0].detail, /等待秒数.*2/);
});

test('已有动态脚本的上游与所在循环受保护，后续步骤仍可编辑', () => {
  const dynamic = { uid: 'js', action: 'web_js', params: { script: 'return "{{var:名称}}"' } };
  const original = [wait(1), { action: 'loop_start', params: { times: '2' } }, dynamic,
    wait(2), { action: 'loop_end', params: {} }, wait(3)];
  for (const op of [update(1, { seconds: 2 }), move(6, 0), insert('wait', {}, 3), remove(4)]) {
    assert.throws(() => plan(original, actions, [op]), /上游/);
  }
  assert.equal(plan(original, actions, [update(6, { seconds: 7 })]).blocks[5].params.seconds, '7');
});
