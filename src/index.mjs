import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { LoomStore } from './core/store.mjs';
import { LoomEngine } from './host/engine.mjs';
import {createWorkerBinder} from './host/worker.mjs';
import {previewTarget} from './host/report-preview.mjs';
import {draftFromManual, generateManualDraft} from './host/manual-workflow.mjs';
import { createLoomContext } from './context/index.mjs';
import {contextError} from './context/budget.mjs';
import {githubRefReader} from './host/github-ref.mjs';
import {createProjectEvidence} from './host/project-evidence.mjs';
import {loomDirectory} from './bootstrap.mjs';

export const name='loom';
export const inject=['loomBootstrap','connection','webServer','workspaceRegistry','workspaceController','sessionController','agents','llm','systemPrompt','tools','tokenMeter','subprocess','permissionPresets'];

/** Compose the persistent work service, native execution and one scoped bus. */
export async function apply(ctx,config={}) {
  const directory=loomDirectory(config);
  const controlPath=join(directory,'control');
  const bootstrap=ctx.loomBootstrap,owner={};
  if(directory!==bootstrap.directory) throw new Error('Loom directory differs from bootstrap; reload the bundle configuration');
  bootstrap.claim(owner);
  for(const agent of ctx.agents.list()) bootstrap.protect(agent);
  const bindingReady={resolve:context=>bootstrap.complete(owner,context),reject:error=>bootstrap.fail(owner,error)};
  ctx.effect(()=>()=>bindingReady.reject(new Error('Loom binding is closed')),'loom: bootstrap generation');
  try {
    return await initialize(ctx,config,bindingReady,directory,controlPath);
  } catch(error) {
    bindingReady.reject(error);
    throw error;
  }
}

async function initialize(ctx,config,bindingReady,directory,controlPath) {
  await mkdir(directory,{recursive:true});
  await mkdir(controlPath,{recursive:true});
  const {workspace}=await ctx.workspaceController.create({path:controlPath});
  const store=new LoomStore(join(directory,'loom.sqlite'));
  ctx.effect(()=>()=>store.close(),'loom: sqlite');
  store.syncWorkspaces(ctx.workspaceRegistry.list().map(w=>({workspaceId:w.id,path:w.path,title:w.title})));
  const worker=createWorkerBinder(store);
  ctx.effect(()=>()=>worker.dispose(),'loom: worker binding');
  let engine;
  const getWork=workId=>store.getWork(workId);
  const projectEvidence=createProjectEvidence(config.dispatchSources,id=>{
    if(id===workspace.workspaceId) return null;
    const project=ctx.workspaceRegistry.get(id);
    if(project===undefined) return null;
    return {id:project.id,path:project.path,title:project.title,knowledge:store.getWorkspace(id)?.knowledge??''};
  });
  const context=await createLoomContext(ctx,{
    directory:join(directory,'context'),workspaceId:workspace.workspaceId,
    getSettings:()=>store.getSettings(),query:request=>store.query(request),
    searchProjectSessions:request=>engine.searchProjectSessions(request),
    projectEvidence,findContinuation:(requestId,sessionId)=>store.findIntentContinuation(requestId,sessionId),
    command:(request,actor,origin)=>engine.command(request,{kind:'agent',...(actor?.sessionId?{sessionId:actor.sessionId}:{})},origin),
    modelCatalog:()=>ctx.sessionController.modelCatalog(),
    resolveBus:id=>ctx.sessionController.resolveAgent(id),
    projectCoordination:{getWork,githubRef:githubRefReader(config.githubRef),executeDecision(request,actor,scope,waitEvidence){
      if(request.type!=='work.resolveWait' || request.workId!==scope.workId) throw contextError('FORBIDDEN','自动复查只能处理当前外部操作');
      const work=getWork(scope.workId);
      if(work===null || work.workspaceId!==scope.workspaceId || request.expectedVersion!==scope.expectedVersion || work.version!==scope.expectedVersion) throw contextError('CONFLICT','协调记录已变化');
      if(request.action==='investigate') return store.startInvestigation(request,actor);
      return store.command(request,actor,{coordinatorSessionId:actor.sessionId,waitEvidence});
    }},
  });
  ctx.effect(()=>()=>context.dispose(),'loom: context');
  engine=new LoomEngine(ctx,store,context,{intervalMs:config.intervalMs ?? 2000,bindWorker:worker.bindAgent,projectEvidence});
  bindingReady.resolve({async bindAgent(agent){await context.bindAgent(agent);await worker.bindAgent(agent);}});
  await context.bindCurrent();
  for(const agent of ctx.agents.list()) {await context.bindAgent(agent);await worker.bindAgent(agent);}
  engine.start();
  ctx.effect(()=>()=>engine.dispose(),'loom: dispatcher');

  const intentSubmissions=new Map();
  function continueIntent(input) {
    const key=input.intentId;
    const running=intentSubmissions.get(key);
    if(running) {
      if(running.workspaceId!==input.workspaceId || running.expectedVersion!==input.expectedVersion)
        throw contextError('CONFLICT','这条请求正在投递，请等总控收到后再操作');
      return running.result;
    }
    const result=submitIntent(input).finally(()=>intentSubmissions.delete(key));
    intentSubmissions.set(key,{workspaceId:input.workspaceId,expectedVersion:input.expectedVersion,result});
    return result;
  }
  async function observeIntent({sessionId,requestId,cursor}) {
    const {state,records}=await engine.native.eventsSince(sessionId,cursor);
    const admitted=records.findIndex(({event})=>event.type==='user/message' && event.data.source.rpcId===requestId);
    const queued=state.queue?.some(item=>item.rpcId===requestId) ?? false;
    const ended=admitted>=0 && records.slice(admitted+1).some(({event})=>event.type==='turn/end');
    return {state,delivered:queued || admitted>=0,ended};
  }
  async function submitIntent(input) {
    const {intentId,workspaceId,expectedVersion}=input;
    if(typeof intentId!=='string' || typeof workspaceId!=='string' || !Number.isSafeInteger(expectedVersion) || expectedVersion<1)
      throw contextError('INVALID','须提供待处理请求、所属项目和请求版本');
    const project=ctx.workspaceRegistry.get(workspaceId);
    if(!project || workspaceId===workspace.workspaceId) throw contextError('WORKSPACE_REQUIRED','须选择所属项目');
    const old=store.getIntent(intentId);
    if(!old) throw contextError('NOT_FOUND','找不到待处理请求');
    const savedReceipt=old.workspaceId===workspaceId ? old.continuation : null;
    if((old.version??1)!==expectedVersion && savedReceipt?.expectedVersion!==expectedVersion) throw contextError('CONFLICT','请求已变化，请重新打开后继续');
    const retry=old.status==='pending' && old.dispatchIssue!==undefined && old.version===expectedVersion;
    if(savedReceipt?.acceptedAt && !retry) return {intent:old,sessionId:savedReceipt.sessionId,requestId:savedReceipt.requestId};
    const receiptFor=(intent,{sessionId,requestId})=>({intent,sessionId,requestId});
    if(savedReceipt && old.status==='resolved' && (await observeIntent(savedReceipt)).delivered)
      return receiptFor(store.acceptIntentContinuation(intentId,savedReceipt.requestId,savedReceipt.sessionId),savedReceipt);
    if(old.status!=='pending') throw contextError('CONFLICT','请求已关联工作');
    let replaceRequestId;
    if(old.continuation && (!savedReceipt || retry)) {
      const reviewed=await observeIntent(old.continuation);
      const undelivered=!old.continuation.acceptedAt && !reviewed.delivered && !reviewed.state.running && !reviewed.state.queue?.length;
      if(!reviewed.ended && !undelivered) throw contextError('CONFLICT','总控还在处理原项目，请等原对话回复后再变更项目');
      replaceRequestId=old.continuation.requestId;
    }
    const current=await context.ensureBus();
    let confirmed=store.prepareIntentContinuation(input,current.sessionId,engine.native.liveCursor(current.sessionId),replaceRequestId);
    if(confirmed.continuation.sessionId!==current.sessionId) {
      const prior=confirmed.continuation;
      const observed=await observeIntent(prior);
      if(observed.delivered) return receiptFor(store.acceptIntentContinuation(intentId,prior.requestId,prior.sessionId),prior);
      if(observed.state.running || observed.state.queue?.length)
        throw contextError('LOOM_INTENT_DELIVERY_UNCONFIRMED','原协调对话仍有活动，请稍后重试');
      confirmed=store.moveIntentContinuation(intentId,prior,current.sessionId,engine.native.liveCursor(current.sessionId));
    }
    const {sessionId,requestId,acceptedAt}=confirmed.continuation;
    if(!acceptedAt) {
      const receipt=await engine.native.prompt(sessionId,requestId,
        `已确认所属项目「${project.title}」。请继续处理：${confirmed.text}\n续办的是 ${intentId}，按此 ID 查询请求。先查本项目可复用的工作流、已有工作及当前阶段依据，再按原请求派发或给建议；按本次回执回复。`);
      if(receipt.accepted!==true) throw contextError('LOOM_INTENT_DELIVERY_UNCONFIRMED','总控尚未确认收到请求，请重试');
    }
    return receiptFor(store.acceptIntentContinuation(intentId,requestId,sessionId),confirmed.continuation);
  }
  const status=()=>({version:'0.1.1',directory,bus:context.getBus(),context:context.getStatus(),engine:engine.status()});
  const handlers={
    status:()=>status(),
    usage:payload=>context.getUsage(payload),
    snapshot:(payload)=>{
      const nativeWorkspaces=engine.native.workspaces();
      store.syncWorkspaces(nativeWorkspaces);
      const workspaces=nativeWorkspaces.map(project=>{
        const {coordinationPaused,version}=store.getWorkspace(project.workspaceId);
        return {...project,coordinationPaused,version};
      });
      return {works:store.query({kind:'work',...payload}),workflows:store.query({kind:'workflow',workspaceId:payload.workspaceId,limit:100}),uses:store.query({kind:'use',workspaceId:payload.workspaceId,limit:100}),workspaces,settings:store.getSettings(),bus:context.getBus(),engine:engine.status(),context:context.getStatus()};
    },
    query:payload=>store.query(payload),
    checkDeletion:payload=>store.checkDeletion(payload),
    continueIntent,
    preview:payload=>previewTarget(store,controlPath,ctx.workspaceRegistry,payload),
    manualDraft:(payload, signal)=>draftFromManual({
      workspace:typeof payload.workspaceId==='string' && payload.workspaceId!==workspace.workspaceId ? ctx.workspaceRegistry.get(payload.workspaceId) : null,
      store, request:payload,
      generate:async evidence=>generateManualDraft(ctx,store.getSettings().roleModels.bus ?? (await engine.native.modelCatalog()).default,evidence,AbortSignal.any([signal,AbortSignal.timeout(90000)])),
    }),
    command:payload=>engine.command(payload,{kind:'user'}),
    models:()=>engine.native.modelCatalog(),
    busSkills:async(_payload,signal)=>({items:await context.listBusSkills(signal)}),
    permissions:()=>ctx.permissionPresets.catalog(),
    ensureBus:()=>context.ensureBus(),
    nativeSessions:({workspaceId},signal)=>engine.native.sessions(workspaceId,signal),
    tick:()=>engine.tick(),
  };
  for(const [endpoint,handler] of Object.entries(handlers)) ctx.connection.fetch.register({
    path:`/api/loom/${endpoint}`,methods:['POST'],requestBody:'buffered',
    fetch:async request=>{
      let envelope;
      try {envelope=await request.json();}
      catch(error) {if(error instanceof SyntaxError) return new Response('Invalid JSON',{status:400});throw error;}
      if(envelope===null || envelope.type!=='client-request' || typeof envelope.rpcId!=='string' || envelope.method!==`loom/${endpoint}`) return new Response('Invalid RPC envelope',{status:400});
      const respond=result=>Response.json({type:'server-response',rpcId:envelope.rpcId,result});
      const payload=envelope.payload;
      if(payload===null || typeof payload!=='object' || Array.isArray(payload)) return respond({ok:false,error:{code:'INVALID',message:'请求参数必须为对象',details:{}}});
      try {return respond({ok:true,value:await handler(payload,request.signal)});}
      catch(error) {
        ctx.logger.error(error);
        return respond({ok:false,error:{code:error.code ?? 'LOOM_ERROR',message:error.message,details:error.code==='INVALID_DEPENDENCY' && error.details?.references ? {references:error.details.references} : {}}});
      }
    },
  });
  ctx.effect(()=>ctx.connection.fetch.register({path:'/api/loom/health',methods:['GET'],requestBody:'buffered',fetch:async()=>Response.json(status())}),'loom: health');
}
