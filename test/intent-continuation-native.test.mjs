import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {installed} from './context-native-helper.mjs';
import {startupHost,testModel,wireText} from './host-native-helper.mjs';
import * as bootstrap from '../src/bootstrap.mjs';
import * as loom from '../src/index.mjs';
import {LoomStore} from '../src/core/store.mjs';

function send(res,delta,finish='stop') {
  const chunk=choices=>`data: ${JSON.stringify({id:'intent-continuation',object:'chat.completion.chunk',choices})}\n\n`;
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(chunk([{index:0,delta,finish_reason:null}])+chunk([{index:0,delta:{},finish_reason:finish}])+'data: [DONE]\n\n');
}
const command=(res,id,request)=>send(res,{tool_calls:[{index:0,id,type:'function',function:{name:'loom_command',arguments:JSON.stringify({request:JSON.stringify(request)})}}]},'tool_calls');
const query=(res,id,request)=>send(res,{tool_calls:[{index:0,id,type:'function',function:{name:'loom_query',arguments:JSON.stringify({request:JSON.stringify(request)})}}]},'tool_calls');

test('confirming a pending request reaches the original bus and links a real proposal',{skip:!installed,timeout:30000},async()=>{
  const original='为第二批已有材料编制清单。', feedback='已把第二批清单的提案放到「待处理」，请核对。';
  let intent,project,admittedWire=0;
  const allow=Promise.withResolvers();
  const host=await startupHost(async(wire,_req,res)=>{
    const last=wire.messages.at(-1);
    if(last.role==='tool' && last.tool_call_id==='proposal') {
      const value=JSON.parse(wireText(last));
      return command(res,'link',{type:'intent.resolve',intentId:intent.id,workspaceId:project,useId:value.use.id});
    }
    if(last.role==='tool' && last.tool_call_id==='link') return send(res,{content:feedback});
    if(last.role==='tool' && last.tool_call_id==='read-intent') {
      const target=JSON.parse(JSON.parse(wireText(last)).text);
      assert.equal(target.workspaceId,project);
      return command(res,'proposal',{type:'use.create',workspaceId:target.workspaceId,model:testModel,reviewRequired:true,
        definition:{title:'第二批清单',stages:[{id:'list',title:'编制清单'}]}});
    }
    if(!wire.tools?.some(t=>t.function.name==='loom_command')) return send(res,{content:'已确认项目的请求'});
    const userText=wire.messages.find(m=>m.role==='user' && wireText(m).includes(original));
    const intentId=wireText(userText).match(/续办的是 ([0-9a-f-]{36})/u)[1];
    assert.equal(intentId,intent.id);
    admittedWire++;
    await allow.promise;
    return query(res,'read-intent',{kind:'intent',detail:true,intentId});
  });
  try {
    const directory=join(host.directory,'loom'); project=host.workspace.id;
    await host.root.plugin(bootstrap,{directory}).await();
    await host.root.plugin(loom,{directory,intervalMs:40}).await();
    const peer=host.ctx.connection.createPeer({principal:{kind:'owner'}});
    try {
      const route=host.ctx.connection.createSharedFetchHandler('/api');
      async function resultOf(endpoint,payload={}) {
        const method=`loom/${endpoint}`;
        const resp=await route.fetch(new Request(`http://localhost/api/${method}`,{method:'POST',body:JSON.stringify({type:'client-request',rpcId:method,method,payload})}),peer);
        assert.equal(resp.status,200,`RPC ${method} must be registered`);
        return (await resp.json()).result;
      }
      async function rpc(endpoint,payload={}) {
        const result=await resultOf(endpoint,payload); assert.equal(result.ok,true,JSON.stringify(result)); return result.value;
      }
      const {sessionId}=await rpc('ensureBus');
      const otherPath=join(host.directory,'other');await mkdir(otherPath);
      const other=(await host.ctx.workspaceController.create({path:otherPath})).workspace.workspaceId;
      await rpc('snapshot');
      const parked=await host.ctx.sessionController.create({workspaceId:project});
      const store=new LoomStore(join(directory,'loom.sqlite'));
      let pending,duplicate;
      try {
        const actor={kind:'agent',sessionId};
        intent=store.command({type:'intent.create',text:original},actor);
        duplicate=store.command({type:'intent.create',text:original},actor);
        store.command({type:'intent.assignProject',intentId:duplicate.id,workspaceId:other,expectedVersion:duplicate.version},{kind:'user'});
        pending=store.prepareIntentContinuation({intentId:intent.id,workspaceId:project,expectedVersion:intent.version},parked.sessionId);
      }
      finally {store.close();}
      const payload={intentId:intent.id,workspaceId:project,expectedVersion:intent.version};
      const [receipt,replay]=await Promise.all([rpc('continueIntent',payload),rpc('continueIntent',payload)]);
      assert.equal(receipt.sessionId,sessionId);
      assert.equal(receipt.requestId,pending.continuation.requestId);
      assert.equal(replay.requestId,receipt.requestId);
      const reassign=await resultOf('continueIntent',{intentId:intent.id,workspaceId:other,expectedVersion:receipt.intent.version});
      assert.equal(reassign.error.code,'CONFLICT');
      allow.resolve();
      const agent=host.ctx.agents.get(sessionId);
      const snapshot=()=>agent.session.snapshotEvents();
      const answer=()=>snapshot().find(event=>event.type==='assistant/message' && event.data.message.content.some(x=>x.type==='text' && x.text===feedback));
      for(let i=0;i<150 && !answer();i++) await delay(40);
      assert.ok(answer(),'expected user-visible feedback in the original conversation');
      const final=(await rpc('query',{kind:'intent'})).items.find(row=>row.id===intent.id);
      assert.equal((await rpc('query',{kind:'intent'})).items.find(row=>row.id===duplicate.id).status,'pending');
      const proposed=(await rpc('query',{kind:'use',useId:final.useId})).items;
      assert.deepEqual([final.status,final.workspaceId,proposed.length,proposed[0]?.definitionSnapshot.title],[ 'resolved', project, 1, '第二批清单' ]);
      assert.equal((await rpc('query',{kind:'work',workspaceId:project})).total,0,'the existing confirmation still gates execution');
      assert.equal((await rpc('continueIntent',payload)).sessionId,sessionId);
      assert.equal(snapshot().filter(e=>e.type==='user/message' && e.data.source?.rpcId===receipt.requestId).length,1);
      assert.equal(admittedWire,1);
    } finally {allow.resolve();await peer.dispose();}
  } finally {await host.close();}
});

test('a proven undelivered request can be reassigned without repeating the old submission',{skip:!installed,timeout:30000},async()=>{
  const host=await startupHost((_wire,_req,res)=>send(res,{content:'已收到改派后的待澄清请求。'}));
  try {
    const directory=join(host.directory,'loom'), oldProject=host.workspace.id;
    const path=join(host.directory,'new'); await mkdir(path);
    const newProject=(await host.ctx.workspaceController.create({path})).workspace.workspaceId;
    await host.root.plugin(bootstrap,{directory}).await();
    await host.root.plugin(loom,{directory,intervalMs:40}).await();
    const peer=host.ctx.connection.createPeer({principal:{kind:'owner'}});
    try {
      const route=host.ctx.connection.createSharedFetchHandler('/api');
      async function rpc(endpoint,payload={}) {
        const method=`loom/${endpoint}`;
        const response=await route.fetch(new Request(`http://localhost/api/${method}`,{method:'POST',body:JSON.stringify({type:'client-request',rpcId:method,method,payload})}),peer);
        const {result}=await response.json(); assert.equal(result.ok,true,JSON.stringify(result)); return result.value;
      }
      const {sessionId}=await rpc('ensureBus');
      const store=new LoomStore(join(directory,'loom.sqlite'));
      let previous;
      try {
        const row=store.command({type:'intent.create',text:'按确认项目核对来件'},{kind:'agent',sessionId});
        previous=store.prepareIntentContinuation({intentId:row.id,workspaceId:oldProject,expectedVersion:row.version},sessionId);
      } finally {store.close();}
      const {requestId,intent}=await rpc('continueIntent',{intentId:previous.id,workspaceId:newProject,expectedVersion:previous.version});
      assert.equal(intent.workspaceId,newProject);
      assert.notEqual(requestId,previous.continuation.requestId);
      const agent=host.ctx.agents.get(sessionId);
      const messages=()=>agent.session.snapshotEvents().filter(e=>e.type==='user/message');
      for(let i=0;i<150 && !messages().some(({data})=>data.source.rpcId===requestId);i++) await delay(40);
      await agent.whenIdle();
      assert.equal(messages().filter(({data})=>data.source.rpcId===requestId).length,1);
      assert.equal(messages().some(({data})=>data.source.rpcId===previous.continuation.requestId),false);
    } finally {await peer.dispose();}
  } finally {await host.close();}
});
