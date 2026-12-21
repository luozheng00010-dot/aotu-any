'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {canvasTool,Assistant} = require('../src/ai-service.cjs');
const {createMcp} = require('../src/ai-mcp.cjs');
const draft = require('../renderer/ai-draft.js');
const actions = [{id:'wait',label:'等待',params:[{name:'seconds',type:'text',default:'1'}]}];
const insert = {op:'insert',after:0,action:'wait',params:{seconds:'2'}};
test('未授权、跨站、非工具请求不能操作草稿',async t=>{
  const server=await createMcp(()=>{throw Error('不应到达')});
  t.after(()=>server.close());
  const {url,headers:[{value}]}=server.config;
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(url,{headers:{authorization:value,origin:'https://example.org'}})).status,403);
  assert.equal((await fetch(url,{headers:{authorization:value}})).status,405);
  await assert.rejects(canvasTool(null,'read_flow',{}),/没有正在处理/);
});
test('模拟 ACP 消息经过真实 HTTP MCP，流式返回仅供预览，结束后草稿不可读',async t=>{
  let rpc;
  class Stub {
    constructor({onEvent}){this.emit=onEvent}
    async connect([server]) {
      rpc=async(method,params)=>{
        const result=await fetch(server.url,{method:'POST',headers:{authorization:server.headers[0].value,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
        return (await result.json()).result;
      };
      assert.ok((await rpc('initialize',{})).capabilities.tools);
      assert.deepEqual((await rpc('tools/list')).tools.map(t=>t.name),['read_flow','actions','inspect_page','propose']);
      return {permission:'read-only'};
    }
    async prompt(){
      const flow=await rpc('tools/call',{name:'read_flow'});
      assert.doesNotMatch(JSON.stringify(flow),/不外发/);
      assert.ok((await rpc('tools/call',{name:'run'})).isError);
      assert.ok(!(await rpc('tools/call',{name:'propose',arguments:{ops:[insert]}})).isError);
      this.emit({type:'text',text:'预览'});
      return {stopReason:'end_turn'};
    }
    close() {}
  }
  const changes=[];
  const agent=new Assistant({Client:Stub,emit:e=>changes.push(e)});
  t.after(()=>agent.reset());
  const blocks=[{action:'wait',uid:'a',params:{seconds:'1',text:'不外发'},output:'不外发'}];
  const proposal=await agent.send({text:'等待',blocks,actions});
  assert.equal(blocks.length,1);
  assert.deepEqual(proposal.ops,[insert]);
  assert.equal(changes.at(-1).text,'预览');
  assert.ok((await rpc('tools/call',{name:'read_flow'})).isError);
});
test('只读网页检查严格绑定本轮端口、标签及页面路径',async()=>{
  const page={port:19753,id:'abc',url:'https://example.org/'};
  const inspect = async arg=>arg.tabId?arg:{pages:[page]};
  await assert.rejects(canvasTool({},'inspect_page',{},inspect),/未附加/);
  const result=await canvasTool({page},'inspect_page',{port:1234,tabId:'other'},inspect);
  assert.equal(result.port,19753); assert.equal(result.tabId,'abc');
  await assert.rejects(canvasTool({page},'inspect_page',{},async()=>({pages:[]})),/重新附加/);
});
test('插入合集内部保持原有分组',()=>{
  const blocks=['a','b'].map(uid=>({uid,action:'wait',groupId:'one',params:{seconds:'1'}}));
  assert.equal(draft.plan(blocks,actions,[{...insert,after:1}]).blocks[1].groupId,'one');
});
