import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { activeRunSQL, investigationConsentSQL, migrate, runLaneSQL } from './migration.mjs';
import { investigationSessionId } from './investigation.mjs';
import { canCompleteResult, resultIncomplete } from './result-recovery.mjs';
import { isUserCleanupCommand, definitionSchema, parameterValues, readPath, checksSchema, declarations, inputsSchema, bounded, reportSchema, documentSchema, zonedTime, sameResultEvidence } from './schema.mjs';

const tables = {work:'works',workflow:'workflows',run:'runs',event:'events',intent:'intents',workspace:'workspaces',control:'controls',use:'uses'};
export const DEFAULT_BUS_SKILLS=Object.freeze(['cooperative-answering']);
const workLaneSQL = `CASE WHEN json_type(w.body,'$.investigation')='object' AND ${investigationConsentSQL('w.body')}
  THEN 'investigation' ELSE 'write' END`;
const occupiedSlotSQL = `EXISTS(SELECT 1 FROM runs r WHERE r.workspaceId=w.workspaceId AND r.status IN ${activeRunSQL}
  AND ${runLaneSQL('r.body')}=(${workLaneSQL}))`;
const dependencyObserved='work.dependencyObserved';
const launchAuthoritySQL = body => `(json_extract(${body},'$.modelConsent.actor.kind')='user' OR (
  json_extract(${body},'$.modelConsent.actor.kind')='host' AND json_extract(${body},'$.modelConsent.actor.source') IN ('bus-auto-start','readonly-investigation')))`;
const readySQL = `w.status='queued'
  AND json_extract(w.body,'$.modelConsent.modelRevision')=json_extract(w.body,'$.modelRevision')
  AND ${launchAuthoritySQL('w.body')}
  AND (json_extract(w.body,'$.modelConsent.actor.kind')='user' OR NOT EXISTS (
    SELECT 1 FROM json_each(w.body,'$.checks') c WHERE c.value->>'kind'='command' AND (
      json_extract(w.body,'$.checksConsent.actor.kind') IS NOT 'user' OR
      json_extract(w.body,'$.checksConsent.checksRevision') IS NOT json_extract(w.body,'$.checksRevision'))))
  AND COALESCE(json_extract(w.body,'$.gate.required'),0)<=COALESCE(json_extract(w.body,'$.gate.released'),0)
  AND EXISTS(SELECT 1 FROM workspaces s WHERE s.id=w.workspaceId AND json_extract(s.body,'$.active')=1)
  AND (json_type(w.body,'$.resultRecovery')='object' OR NOT EXISTS(SELECT 1 FROM json_each(w.body,'$.dependsOn') d
    LEFT JOIN works prerequisite ON prerequisite.id=d.value WHERE prerequisite.status IS NULL OR prerequisite.status!='accepted'))`;
const legacyNativeDiagnosticSQL=`CASE WHEN json_type(r.body,'$.pendingInput') IS NULL THEN r.body->>'diagnostic' END`;
const nativeQuestionSQL=`EXISTS(SELECT 1 FROM json_each(r.body,'$.observation.questionReceipts') receipt
  JOIN json_each(r.body,'$.observation.questionCalls') call
    ON call.value->>'callSeq'=receipt.value->>'callSeq' AND call.value->>'callId'=receipt.value->>'callId'
    AND call.value->>'turn'=receipt.value->>'turn' AND call.value->>'step'=receipt.value->>'step'
    AND call.value->>'sessionId'=receipt.value->>'sessionId' AND call.value->>'requestId'=receipt.value->>'requestId'
  WHERE receipt.value->>'status' IN ('open','continued') AND receipt.value->>'sessionId'=r.body->>'sessionId'
    AND receipt.value->>'requestId'=r.body->>'requestId')`;
const nativeDecisionSQL=`(SELECT CASE
    WHEN EXISTS(SELECT 1 FROM json_each(r.body,'$.pendingInput') WHERE value='approval')
      OR (${legacyNativeDiagnosticSQL}) LIKE '等待原生交互：approval%' THEN 'native_approval'
    WHEN EXISTS(SELECT 1 FROM json_each(r.body,'$.pendingInput') WHERE value='question')
      OR ${nativeQuestionSQL} THEN 'native_question'
    WHEN json_array_length(r.body,'$.pendingInput')>0
      OR (${legacyNativeDiagnosticSQL}) LIKE '等待原生交互：%' THEN 'native_other' END
  FROM runs r WHERE r.workId=works.id AND r.workspaceId=works.workspaceId AND r.body->>'sessionId'=works.body->>'sessionId'
    AND r.status IN ('dispatching','accepted','running') ORDER BY r.seq DESC LIMIT 1)`;
const workDecisionSQL=`CASE
  WHEN status='awaiting_model' THEN 'execution'
  WHEN status IN ('queued','paused') AND (
    ${launchAuthoritySQL('body')} IS NOT TRUE
    OR json_extract(body,'$.modelConsent.modelRevision') IS NOT json_extract(body,'$.modelRevision')
    OR (EXISTS(SELECT 1 FROM json_each(works.body,'$.checks') c WHERE json_extract(c.value,'$.kind')='command')
      AND (json_extract(body,'$.checksConsent.actor.kind') IS NOT 'user'
        OR json_extract(body,'$.checksConsent.checksRevision') IS NOT json_extract(body,'$.checksRevision')))) THEN 'execution'
  WHEN status='queued' AND COALESCE(json_extract(body,'$.gate.required'),0)>COALESCE(json_extract(body,'$.gate.released'),0)
    AND NOT EXISTS(SELECT 1 FROM json_each(works.body,'$.dependsOn') d
      LEFT JOIN works dependency ON dependency.id=d.value WHERE dependency.status IS NOT 'accepted') THEN 'gate'
  WHEN status IN ('dispatching','running') THEN ${nativeDecisionSQL}
  WHEN status='failed' AND body->>'$.result.reason'='result-incomplete' OR status='review' AND (
    body->>'$.result.review.source'='native-report' OR EXISTS (
      SELECT 1 FROM json_each(body,'$.outputs') o WHERE o.value->>'required'=1 AND NOT EXISTS (
        SELECT 1 FROM json_each(body,'$.result.outputs') delivered WHERE delivered.key=o.value->>'name')))
    THEN 'complete_result'
  WHEN status='review' THEN 'result'
  WHEN status='paused' AND json_type(body,'$.wait.missingInformation')='text' THEN 'external_input'
  WHEN status='paused' AND json_type(body,'$.wait.coordination.failure')='text' THEN 'coordination_retry'
  END`;
const workCategorySQL=`CASE WHEN status IN ('accepted','cancelled') THEN 'completed'
  WHEN (${workDecisionSQL}) IS NOT NULL THEN 'interaction' ELSE 'pending' END`;
const now = () => new Date().toISOString();
const maxCoordinationAttempts=3;
const dueCoordinationSQL=`CASE WHEN json_extract(w.body,'$.wait.coordination.attempt')>=${maxCoordinationAttempts}
  AND json_type(w.body,'$.wait.coordination.claimedAt') IS NULL THEN json_extract(w.body,'$.wait.nextCheckAt')
  ELSE COALESCE(json_extract(w.body,'$.wait.coordination.retryAt'),json_extract(w.body,'$.wait.nextCheckAt')) END`;
function recordBody(kind,row) {
  const value=JSON.parse(row.body);
  if(kind==='work') value.documents??=[];
  if(kind==='workspace') value.coordinationPaused??=false;
  return value;
}
function canonical(value) {
  if(Array.isArray(value)) return value.map(canonical);
  if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}
const fingerprint = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function approvedModel(run,model) {
  const consent=run.modelConsent;
  return consent!==null && consent!==undefined && (consent.actor.kind==='user' ||
    consent.actor.kind==='host' && consent.actor.source==='bus-auto-start') &&
    consent.modelRevision===run.modelRevision && fingerprint(run.model)===fingerprint(model) && fingerprint(consent.model)===fingerprint(model);
}
function hasReviewEvidence(review) {
  return review?.passed===true && review.evidence!==null && Object.keys(review.evidence).length>0;
}
function checksPassed(run,results) {
  if(results.length!==run.checks.length) return false;
  if(run.checks.some(c=>c.kind==='command')) {
    const consent=run.checksConsent;
    if(!consent || consent.actor.kind!=='user' || consent.checksRevision!==run.checksRevision ||
      consent.checksHash!==createHash('sha256').update(JSON.stringify(run.checks)).digest('hex')) return false;
  }
  return run.checks.every((check,i)=>{
    const result=results[i], definition={...(result.check??result)};
    if(definition.kind==='command') {definition.args??=[]; definition.expectedExit??=0;}
    return result.passed===true && result.status!=='blocked' && Object.keys(check).every(key=>
      definition[key]!==undefined && fingerprint(definition[key])===fingerprint(check[key]));
  });
}
function fail(code, message, details={}) { throw Object.assign(new Error(message), {code,details}); }
function requireValue(ok, message, code='INVALID_INPUT') { if (!ok) fail(code,message); }
function text(value, name) { requireValue(typeof value==='string' && value.trim().length>0,`${name}须为非空文字`); return value; }
function modelSchema(model) {
  requireValue(model && typeof model==='object','模型格式错误');
  text(model.provider,'模型provider'); text(model.model,'模型名称');
  if(model.reasoningEffort!==undefined) text(model.reasoningEffort,'推理强度');
  return {provider:model.provider,model:model.model,...(model.reasoningEffort===undefined?{}:{reasoningEffort:model.reasoningEffort})};
}

export class LoomStore {
  #db;
  constructor(file) {
    this.#db=new DatabaseSync(file);
    let initialized=false;
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      this.#transaction(()=>{
    this.#db.exec(`CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_documents(id TEXT PRIMARY KEY,workId TEXT NOT NULL REFERENCES works(id),body TEXT NOT NULL);`);
    for(const table of Object.values(tables)) {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        workspaceId TEXT, workflowId TEXT, workId TEXT, status TEXT, body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS ${table}_workspace ON ${table}(workspaceId,seq);
        CREATE INDEX IF NOT EXISTS ${table}_workflow ON ${table}(workflowId,seq);
        CREATE INDEX IF NOT EXISTS ${table}_work ON ${table}(workId,seq);
        CREATE INDEX IF NOT EXISTS ${table}_status ON ${table}(status,seq);`);
    }
    migrate(this.#db,this.#settings().permissionPreset);
    this.#db.exec(`CREATE INDEX IF NOT EXISTS works_use ON works(json_extract(body,'$.useId'),seq);
      CREATE INDEX IF NOT EXISTS runs_session ON runs(json_extract(body,'$.sessionId'),seq);
      CREATE INDEX IF NOT EXISTS works_session ON works(json_extract(body,'$.sessionId'),seq);
      CREATE UNIQUE INDEX IF NOT EXISTS works_session_active ON works(json_extract(body,'$.sessionId'))
        WHERE status NOT IN ('accepted','cancelled','failed') AND json_extract(body,'$.sessionId') IS NOT NULL;`);
    });initialized=true;} finally {if(!initialized) this.#db.close();}
  }
  close() { this.#db.close(); }
  #resolvedInputs(work) {
    if(work.resultRecovery!==undefined) {
      const run=this.#required('run',work.resultRecovery.runId);
      requireValue(run.workId===work.id && run.sessionId===work.sessionId,'补交结果来源与原工作不符','CONFLICT');
      return {inputs:run.inputs,consumedResults:run.consumedResults};
    }
    if(work.investigation!==undefined) {
      const value=work.inputs.manifest.value;
      return {inputs:{manifest:value},consumedResults:[{inputName:'manifest',...work.investigation.source,path:[],value}]};
    }
    if(work.wait!==null) {
      const row=this.#db.prepare('SELECT body FROM runs WHERE workId=? ORDER BY seq DESC LIMIT 1').get(work.id);
      const run=JSON.parse(row.body);
      return {inputs:run.inputs,consumedResults:run.consumedResults};
    }
    const inputs={},consumedResults=[];
    for(const [name,ref] of Object.entries(work.inputs)) {
      if(ref.kind==='value') {inputs[name]=ref.value;continue;}
      const upstream=this.#required('work',ref.workId);
      if(upstream.status!=='accepted' || upstream.result===null || !Object.hasOwn(upstream.result.outputs??{},ref.output)) return null;
      const resolved=readPath(upstream.result.outputs[ref.output],ref.path);
      if(!resolved.found) return null;
      inputs[name]=resolved.value;
      consumedResults.push({inputName:name,workId:upstream.id,runId:upstream.result.runId,resultVersion:upstream.result.version,output:ref.output,path:ref.path,value:resolved.value});
    }
    return {inputs,consumedResults};
  }
  readyWork(limit=20) {
    requireValue(Number.isInteger(limit) && limit>0 && limit<=200,'调度条数须为1至200');
    return this.#transaction(()=>{
      const ready=[],selected={write:new Set(),investigation:new Set()};
      const rows=this.#db.prepare(`SELECT w.body,${workLaneSQL} AS lane FROM works w WHERE ${readySQL}
        AND NOT ${occupiedSlotSQL} ORDER BY w.seq`);
      for(const row of rows.iterate()) {
        const work=recordBody('work',row),workspaces=selected[row.lane];
        if(workspaces.has(work.workspaceId) || this.#resolvedInputs(work)===null) continue;
        ready.push(work);workspaces.add(work.workspaceId);if(ready.length===limit) break;
      }
      return ready;
    },'DEFERRED');
  }
  listDependencyBlockers(workspaceId,limit=20) {
    text(workspaceId,'项目ID');
    requireValue(Number.isInteger(limit) && limit>0 && limit<=200,'依赖阻塞条数须为1至200');
    return this.#dependencyBlockers(workspaceId,limit,0);
  }
  recordDependencyBlockers(limit=20) {
    requireValue(Number.isInteger(limit) && limit>0 && limit<=200,'依赖阻塞条数须为1至200');
    return this.#transaction(()=>this.#dependencyBlockers(null,limit,1).map(({workId,workVersion,sessionId,runId,resultVersion,reason,eventCursor,blockedWorks})=>
      this.#event(dependencyObserved,this.#required('work',workId),{kind:'host'},{workVersion,sessionId,runId,resultVersion,reason,eventCursor,blockedWorks})));
  }
  #dependencyBlockers(workspaceId,limit,unobservedOnly) {
    return this.#db.prepare(`SELECT p.id AS workId,p.workspaceId,p.status,
      json_extract(p.body,'$.version') AS workVersion,
      COALESCE(json_extract(r.body,'$.sessionId'),json_extract(p.body,'$.sessionId')) AS sessionId,
      r.id AS runId,json_extract(r.body,'$.resultVersion') AS resultVersion,
      json_extract(r.body,'$.reason') AS reason,json_extract(r.body,'$.cursor') AS eventCursor,COUNT(*) AS blockedWorks
      FROM works w JOIN workspaces project ON project.id=w.workspaceId
      JOIN json_each(w.body,'$.dependsOn') dependency
      JOIN works p ON p.id=dependency.value AND p.workspaceId=w.workspaceId
      LEFT JOIN runs r ON r.id=(SELECT latest.id FROM runs latest WHERE latest.workId=p.id
        AND latest.workspaceId=p.workspaceId AND latest.status='failed' ORDER BY latest.seq DESC LIMIT 1)
      WHERE (? IS NULL OR w.workspaceId=?) AND w.status='queued' AND json_type(w.body,'$.resultRecovery') IS NULL
        AND p.status='failed' AND json_extract(project.body,'$.active')=1
      AND (?=0 OR NOT EXISTS(SELECT 1 FROM events e WHERE e.workId=p.id AND e.workspaceId=p.workspaceId
        AND json_extract(e.body,'$.type')=? AND json_extract(e.body,'$.detail.workVersion')=json_extract(p.body,'$.version')))
      GROUP BY p.id ORDER BY p.seq LIMIT ?`).all(workspaceId,workspaceId,unobservedOnly,dependencyObserved,limit).map(row=>({...row}));
  }
  reserveRun(workId) {
    return this.#transaction(()=>{
      const work=this.#required('work',workId);
      const existing=this.#db.prepare(`SELECT body FROM runs WHERE workId=? AND status IN ${activeRunSQL}`).get(workId);
      if(existing) return JSON.parse(existing.body);
      const {lane,busy}=this.#db.prepare(`SELECT ${workLaneSQL} AS lane,${occupiedSlotSQL} AS busy FROM works w WHERE w.id=?`).get(workId);
      requireValue(!busy,'工作区已有执行中的任务','WORKSPACE_BUSY');
      requireValue(this.#db.prepare(`SELECT id FROM works w WHERE w.id=? AND ${readySQL}`).get(workId),'任务尚未满足派发条件','NOT_READY');
      const workspace=this.#workspace(work.workspaceId);
      const workflow=work.definitionSnapshot;
      const resolved=this.#resolvedInputs(work);requireValue(resolved!==null,'工作输入尚未就绪','NOT_READY');
      work.sessionId??=`session-${randomUUID()}`;
      work.status='dispatching'; this.#saveWork(work);
      const recovery=work.resultRecovery;
      const run={id:randomUUID(),workId,workspaceId:work.workspaceId,workflowId:work.workflowId,lane,
        sessionId:work.sessionId,requestId:randomUUID(),model:work.model,modelRevision:work.modelRevision,
        modelConsent:work.modelConsent,workVersion:work.version,permissionPreset:work.permissionPreset,
        checks:work.checks,checksRevision:work.checksRevision,checksConsent:work.checksConsent,
        prompt:`任务：${work.title}\n要求：${work.description}\n范围：${work.scope}\n工作区：${workspace.path}\n工作区共享知识：${workspace.knowledge}\n流程：${workflow?.description??'未分类'}\n流程共享知识：${workflow?.knowledge??''}\n当前反馈：${work.feedback??''}\n检查定义：${JSON.stringify(work.checks)}`+
          '\nLoom调度器已核实本次运行的依赖与人工关卡满足派发条件（预留时持久快照）：'+
          `\n依赖快照：${JSON.stringify(work.dependsOn.map(id=>{const dependency=this.#required('work',id); return {id:dependency.id,status:dependency.status};}))}`+
          `\n人工关卡快照：${JSON.stringify(work.gate)}`+
          '\n执行说明：快照仅适用于本次运行。对快照中已满足的依赖及已释放的人工关卡，无需再次询问是否允许执行本次任务；按上述任务范围继续。新的需求歧义、范围变更或新增授权事项仍须向用户澄清或确认。',
        ...resolved,useId:work.useId,operationId:work.id,wait:work.wait,reportFormat:'bilingual-v1',reports:[],outputs:{},resultVersion:null,
        status:'dispatching',cursor:-1,createdAt:now()};
      if(recovery!==undefined) {
        run.resultRecovery=recovery;
        run.permissionPreset='read-only';
        run.prompt=`仅补交「${work.title}」的已有结果。根据本会话和项目内的实际凭据提交 loom_report；只读取已有文件，业务执行保持原状。凭据不足时说明具体缺项，不猜测结果。`+
          `\n原工作：${work.description}\n补充的结果位置或说明：${recovery.information || '从本会话定位已有凭据'}`;
      }
      if(work.dispatchEvidence) {
        run.dispatchEvidence=work.dispatchEvidence;
        run.prompt+=`\n本次派发依据（供对照，权限由上文范围决定）：${JSON.stringify(run.dispatchEvidence)}`;
      }
      run.prompt+=`\n本次输入：${JSON.stringify(resolved.inputs)}\n消费结果版本：${JSON.stringify(resolved.consumedResults)}\n稳定操作标识operationId：${work.id}\n输出声明：${JSON.stringify(work.outputs)}`;
      if(work.outputs.some(output=>output.evidence)) run.prompt+=`\n本次结果凭据标识：${run.requestId}。file 填本次生成的项目内文本回执相对路径，正文须含此标识与实际结果；source 填 {sourceId,quote}，引用已登记业务结果源中包含此标识的原文。`;
      run.prompt+='\n使用loom_report提交具名结果（kind=result）、外部等待（kind=wait）、回执不确定（kind=uncertain）或求助（kind=help）。报告为候选，检查和验收由Host完成。';
      run.prompt+='\n请在同一次 loom_report 中提交你实际撰写的 document:{english,chinese} Markdown 正文，summary 保留简短摘要。优先使用可用且适用的报告技能。先用简短英文写明结论、证据、未决事项或所需决定，术语一致；再忠实翻译为自然中文，保留数字、条件和不确定性。';
      run.prompt+='\n完成工作即使没有文件或声明输出也须提交双语正文。outputs 保存声明的交接值，无声明时为 {}。deliverables:[{title,path}] 仅列本次实际直接交给用户的文件，path 使用项目内相对路径；无交付文件时省略或填 []。';
      run.prompt+='\n外部等待请记录原操作引用、完成条件及下次核对时间。缺少关键事实时，用 help 说明缺口、已查来源和所需证据。';
      if(work.wait?.remoteRef) run.prompt+=`\n恢复操作须先核原操作状态，继续同一operationId；总控交接和用户补充是核对线索，不是变更范围或重复提交的授权。\n现有外部操作记录：${JSON.stringify(work.wait)}`;
      else if(work.wait?.kind==='help') run.prompt+=`\n按当前工作范围查证并继续。\n求助与交接记录：${JSON.stringify(work.wait)}`;
      if(work.investigation!==undefined) run.prompt=`[Loom investigation]\n读取固定文本输出，将原值作为 loom_report 的 outputs.fact 提交。\n本次输入：${JSON.stringify(run.inputs)}`;
      this.#put('run',run); this.#event('run.reserved',run,{kind:'host'},{runId:run.id,requestId:run.requestId});
      return run;
    });
  }
  markRunAccepted(runId,cursor) {
    requireValue(Number.isSafeInteger(cursor) && cursor>=-1,'事件游标须为大于等于-1的安全整数');
    return this.#transaction(()=>{
      const run=this.#required('run',runId);
      run.cursor=Math.max(run.cursor,cursor);
      if(!run.acceptedAt) {
        run.acceptedAt=now();
        this.#event('run.accepted',run,{kind:'host'},{runId,cursor});
      }
      if(run.status==='dispatching') run.status='accepted';
      if(run.nativeFault?.scope==='run') { run.nativeFault=null;run.diagnostic=null; }
      return this.#put('run',run);
    });
  }
  updateRun(runId,patch) {
    requireValue(patch && typeof patch==='object' && !Array.isArray(patch),'运行更新须为对象');
    for(const key of Object.keys(patch)) requireValue(['cursor','status','diagnostic','running','observation','nativeFault','deliveryAttempts','pendingInput'].includes(key),'运行更新包含不可修改字段');
    if(patch.pendingInput!==undefined) requireValue(Array.isArray(patch.pendingInput) && patch.pendingInput.every(kind=>['approval','question','other'].includes(kind)),'原生交互类型无效');
    if(patch.cursor!==undefined) requireValue(Number.isSafeInteger(patch.cursor) && patch.cursor>=-1,'事件游标须为大于等于-1的安全整数');
    if(patch.status!==undefined) requireValue(['dispatching','running'].includes(patch.status),'终态须通过完成或控制回执记录','INVALID_STATE');
    if(patch.running!==undefined) requireValue(typeof patch.running==='boolean','运行标记须为布尔值');
    return this.#transaction(()=>{
      const run=this.#required('run',runId), work=this.#required('work',run.workId);
      requireValue(['dispatching','accepted','running','pause_requested','cancel_requested'].includes(run.status),'运行已终结','INVALID_STATE');
      const stale=patch.cursor!==undefined && patch.cursor<run.cursor;
      if(patch.cursor!==undefined) run.cursor=Math.max(run.cursor,patch.cursor);
      if(patch.diagnostic!==undefined) run.diagnostic=patch.diagnostic;
      if(patch.nativeFault!==undefined) run.nativeFault=patch.nativeFault;
      if(patch.deliveryAttempts!==undefined) run.deliveryAttempts=patch.deliveryAttempts;
      if(!stale && patch.pendingInput!==undefined) run.pendingInput=patch.pendingInput;
      if(patch.observation!==undefined) {
        requireValue(patch.observation && typeof patch.observation==='object' && !Array.isArray(patch.observation),'原生观察须为对象');
        if(!stale) run.observation=patch.observation;
      }
      if(patch.running!==undefined) run.nativeRunning=patch.running;
      const observedRunning=!stale && patch.observation && patch.observation.admitted===true && Number.isSafeInteger(patch.observation.ownedTurn);
      const target=patch.running===true || observedRunning?'running':patch.status;
      if(target!==undefined && !['pause_requested','cancel_requested'].includes(run.status)) {
        requireValue(!['accepted','running'].includes(run.status) || target==='running','运行状态须保持单调','INVALID_STATE');
        run.status=target;
        if(work.status!==target) {work.status=target; this.#saveWork(work);}
      }
      this.#event('run.updated',run,{kind:'host'},{runId,patch});
      return this.#put('run',run);
    });
  }
  finishRun(runId,{reason,summary,eventCursor,checks=[],review=null,reportCallId,resultEvidence}) {
    text(reason,'运行完成原因');
    requireValue(typeof summary==='string','运行摘要须为文字');
    requireValue(Number.isSafeInteger(eventCursor) && eventCursor>=-1,'事件游标须为大于等于-1的安全整数');
    requireValue(Array.isArray(checks),'检查结果须为数组');
    requireValue(checks.every(result=>result && typeof result==='object' && !Array.isArray(result) && typeof result.passed==='boolean'),'每项检查结果须含布尔passed字段');
    if(review!==null) {
      requireValue(typeof review.passed==='boolean' && typeof review.summary==='string','预验收格式错误');
      text(review.source,'预验收来源');
      requireValue(review.evidence!==undefined,'预验收须包含证据');
    }
    return this.#transaction(()=>{
      const run=this.#required('run',runId), work=this.#required('work',run.workId);
      const hash=fingerprint({reason,summary,eventCursor,checks,review,reportCallId,resultEvidence});
      if(run.finishHash) {
        requireValue(run.finishHash===hash,'运行已保存不同完成结果','CONFLICT');
        return run;
      }
      requireValue(['dispatching','accepted','running'].includes(run.status),'当前运行须先完成停止对账','INVALID_STATE');
      let verification=null;
      if(work.investigation!==undefined) {
        verification=this.#verifyInvestigation(work,run,reason,reportCallId);
        reason=verification===null?'investigation-unconfirmed':'completed';
        summary=verification===null?'协查未取得当前有效的原生结果':'已核实固定版本的文本输出';
        reportCallId=verification===null?undefined:reportCallId;
        review={passed:verification!==null,summary,source:'native-investigation',evidence:verification===null?[]:verification};
      }
      let outputs={},deliverables=[];
      if(reportCallId!==undefined) {
        const candidate=run.reports.find(c=>c.source.callId===reportCallId);
        requireValue(candidate && candidate.report.kind==='result','须选择当前运行的结果报告','INVALID_INPUT');
        summary=candidate.report.summary;outputs=candidate.report.outputs;run.reportCallId=reportCallId;
        deliverables=candidate.report.deliverables??[];
        if(candidate.report.document) this.#appendDocument(work,run.id,'worker','执行报告',candidate.report.document);
      }
      if(resultEvidence!==undefined) run.resultEvidence=resultEvidence;
      if(reason==='completed' && work.investigation===undefined &&
        (review?.source==='native-report' || !this.#outputsComplete(work,outputs))) reason='result-incomplete';
      run.outputs=outputs;run.resultVersion=work.version+1;
      run.status=reason==='completed'?'completed':'failed';
      run.reason=reason; run.summary=summary; run.cursor=Math.max(run.cursor,eventCursor);
      run.checkResults=checks; run.review=review; run.finishedAt=now(); run.finishHash=hash;
      work.status=reason==='completed'?'review':'failed';
      work.wait=null;
      delete work.resultRecovery;
      work.result={runId,reason,summary,checks,review,outputs,deliverables,version:run.resultVersion,acceptance:null,
        ...(resultEvidence===undefined?{}:{evidence:resultEvidence})};
      run.verificationPassed=reason==='completed' && hasReviewEvidence(review) && checksPassed(run,checks) && this.#outputsComplete(work,outputs) && this.#resultEvidenceComplete(work,run);
      const authorization=work.authorization;
      const automaticHandoff=authorization?.actor.kind==='host' && authorization.actor.source==='bus-auto-start' && deliverables.length===0;
      const supersededInput=run.resultRecovery!==undefined && work.inputChanges.length>0;
      if(authorization?.autoAccept && (authorization.actor.kind==='user' || automaticHandoff || verification!==null) && run.verificationPassed && !supersededInput) {
        work.status='accepted';
        work.result.acceptance={mode:'work',actor:work.authorization.actor,authorization:work.authorization,
          at:now(),runId,workVersion:work.version,resultVersion:work.result.version};
        this.#event('work.autoAccepted',work,{kind:'host'},{runId,authorization:work.authorization});
      }
      this.#saveWork(work); this.#put('run',run);
      this.#event('run.finished',run,{kind:'host'},{runId,reason,cursor:run.cursor});
      if(work.investigation!==undefined) this.#returnInvestigation(work,run,verification);
      return run;
    });
  }
  #outputsComplete(work,outputs) { return work.outputs.every(o=>!o.required || Object.hasOwn(outputs,o.name)); }
  #resultEvidenceComplete(work,run) {
    return work.outputs.every(output=>!output.evidence || (!output.required && !Object.hasOwn(run.outputs,output.name)) ||
      run.resultEvidence?.some(receipt=>receipt.name===output.name && receipt.kind===output.evidence && receipt.status==='found'));
  }
  #acceptanceRetryTarget(input,resultVersion) {
    const work=this.#required('work',input.workId);
    this.#version(work,input,true);
    requireValue(!resultIncomplete(work),'须先补齐必需结果','MISSING_OUTPUT');
    const result=work.result;
    requireValue(work.status==='review' && result?.reason==='completed' && result.acceptance===null,'工作须有当前待验收结果','INVALID_STATE');
    requireValue(result.runId===input.runId && (resultVersion===undefined || result.version===resultVersion),'须重新预验收当前执行结果','CONFLICT');
    const run=this.#required('run',input.runId);
    requireValue(run.status==='completed' && run.workId===work.id && run.resultVersion===result.version,'运行与结果版本不符','CONFLICT');
    requireValue(run.review?.source==='acceptance-error' && result.review?.source==='acceptance-error','当前预验收意见已更新','INVALID_STATE');
    requireValue(this.#outputsComplete(work,run.outputs),'须先补全必需输出','MISSING_OUTPUT');
    requireValue(checksPassed(run,run.checkResults) && this.#resultEvidenceComplete(work,run),'须先处理未通过或缺失的客观证据','NOT_READY');
    const candidate=run.reports.find(report=>report.source.callId===run.reportCallId);
    requireValue(run.observation?.completion?.reason==='completed' && (run.reportFormat!=='bilingual-v1' || candidate?.report.document || Object.keys(run.outputs).length),'须先补齐本次执行的报告证据','NOT_READY');
    return {work,run};
  }
  prepareAcceptanceRetry(input,actor) {
    const identity=this.#commandIdentity(input,actor);
    requireValue(input.type==='work.retryAcceptance','重新预验收命令类型错误');
    return this.#transaction(()=>{
      const previous=this.#replayCommand(identity);
      return previous===undefined?this.#acceptanceRetryTarget(input):{previous};
    },'DEFERRED');
  }
  finishAcceptanceRetry(input,actor,resultVersion,review) {
    const identity=this.#commandIdentity(input,actor);
    requireValue(input.type==='work.retryAcceptance' && Number.isSafeInteger(resultVersion),'重新预验收回执缺少当前结果版本');
    requireValue(typeof review.passed==='boolean' && typeof review.summary==='string' && review.evidence!==undefined,'预验收格式错误');
    text(review.source,'预验收来源');
    return this.#transaction(()=>{
      const replay=this.#replayCommand(identity);
      if(replay!==undefined) return replay;
      const {work,run}=this.#acceptanceRetryTarget(input,resultVersion);
      const previous=run.review;
      run.initialReview??=previous;
      run.review=work.result.review=review;
      run.verificationPassed=hasReviewEvidence(review);
      this.#put('run',run);
      const saved=this.#saveWork(work);
      this.#event(input.type,saved,identity.actor,{runId:run.id,resultVersion,previous,review});
      if(identity.key!==undefined) this.#db.prepare('INSERT INTO commands VALUES(?,?,?)').run(identity.key,identity.hash,JSON.stringify(saved));
      return saved;
    });
  }
  getActiveRunForSession(sessionId) {
    text(sessionId,'会话ID');
    const row=this.#db.prepare(`SELECT body FROM runs WHERE json_extract(body,'$.sessionId')=? AND status IN ${activeRunSQL}`).get(sessionId);
    return row?JSON.parse(row.body):null;
  }
  reportRun(runId,report,source) {
    bounded(report);bounded(source);
    requireValue(source && Object.keys(source).every(k=>['sessionId','requestId','turn','step','callId'].includes(k)),'报告来源格式错误');
    text(source.sessionId,'会话ID');text(source.requestId,'请求ID');text(source.callId,'工具调用ID');
    requireValue(Number.isSafeInteger(source.turn) && source.turn>=0,'报告轮次须为非负整数');
    if(source.step!==undefined) requireValue(Number.isSafeInteger(source.step) && source.step>=0,'报告步骤须为非负整数');
    return this.#transaction(()=>{
      const run=this.#required('run',runId);
      requireValue(source.sessionId===run.sessionId && source.requestId===run.requestId,'报告执行身份不符','FORBIDDEN');
      const previous=run.reports.find(c=>c.source.callId===source.callId);
      if(previous) {requireValue(fingerprint({report,source})===fingerprint({report:previous.report,source:previous.source}),'工具调用已有不同报告','CONFLICT');return previous;}
      requireValue(['dispatching','accepted','running'].includes(run.status),'当前运行不接受报告','INVALID_STATE');
      requireValue(run.reports.length<20,'运行报告候选最多20项','INVALID_INPUT');
      if(run.resultRecovery!==undefined) requireValue(['result','help'].includes(report.kind),'补交结果可提交已有成果或说明所缺凭据');
      const work=this.#required('work',run.workId);
      if(work.investigation!==undefined) {
        requireValue(this.canDispatchInvestigation(work,run),'协查或来源版本已变化','CONFLICT');
        requireValue(report.kind==='result' && !report.deliverables?.length,'协查仅接受文本结果报告');
        requireValue(report.outputs && report.outputs.fact===run.inputs.manifest,'结果须与固定版本的证据一致');
      }
      reportSchema(report,work);
      const candidate={report,source};run.reports.push(candidate);this.#put('run',run);
      this.#event('run.reported',run,{kind:'host'},{runId,callId:source.callId,kind:report.kind});return candidate;
    });
  }
  #investigationSource(workspaceId,pin) {
    const work=this.#get('work',pin.workId);
    if(work===null || work.workspaceId!==workspaceId || work.investigation!==undefined) return null;
    const result=work.result;
    if(work.status!=='accepted' || !result?.acceptance || result.runId!==pin.runId || result.version!==pin.resultVersion ||
      !work.outputs.some(output=>output.name===pin.output) || !Object.hasOwn(result.outputs,pin.output)) return null;
    const run=this.#get('run',pin.runId), value=result.outputs[pin.output];
    if(run===null || run.workId!==work.id || run.workspaceId!==workspaceId || run.status!=='completed' || run.resultVersion!==pin.resultVersion ||
      typeof value!=='string' || !value.trim() || Buffer.byteLength(value)>2048 || run.outputs[pin.output]!==value) return null;
    return {run,value};
  }

  startInvestigation(input,actor) {
    requireValue(actor.kind==='agent' && typeof actor.sessionId==='string','协查须由当前项目协调员安排','FORBIDDEN');
    requireValue(Object.keys(input).every(key=>['type','workId','expectedVersion','operationId','action','source'].includes(key)),'协查参数无效');
    const pin=input.source;
    requireValue(pin && typeof pin==='object' && Object.keys(pin).length===4 && ['workId','runId','output'].every(key=>typeof pin[key]==='string' && pin[key]) &&
      Number.isSafeInteger(pin.resultVersion) && pin.resultVersion>0,'协查须提供确切的工作、运行、结果版本和输出名称');
    return this.#transaction(()=>{
      const parent=this.#required('work',input.workId); this.#version(parent,input,true);
      const wait=parent.wait;
      requireValue(parent.status==='waiting' && wait?.kind==='help' && wait.operationId===input.operationId && typeof wait.coordination?.actionId==='string',
        '当前求助或协调版本已变化','CONFLICT');
      requireValue(parent.investigation===undefined && wait.investigation===undefined,'这次求助已有协查','CONFLICT');
      this.#workspace(parent.workspaceId);
      const original=this.#required('run',wait.source.runId);
      requireValue(original.status==='waiting' && original.workId===parent.id && original.workspaceId===parent.workspaceId && original.sessionId===parent.sessionId &&
        original.requestId===wait.source.requestId && original.reportCallId===wait.source.callId,'原工作尚未完成安全让位','CONFLICT');
      const source=this.#investigationSource(parent.workspaceId,pin);
      requireValue(source!==null,'来源须为本项目已验收的固定版本文本输出','INVALID_SOURCE');
      requireValue(parent.model!==null && approvedModel(parent,parent.model) && approvedModel(original,parent.model) && approvedModel(source.run,parent.model),
        '协查须沿用原工作和来源运行已经批准的同一模型','FORBIDDEN');
      const child=this.#newWork({workspaceId:parent.workspaceId,title:'核实已验收的文本输出',model:parent.model,permissionPreset:null,
        inputs:{manifest:{kind:'value',value:source.value}},outputs:[{name:'fact',required:true}]});
      child.sessionId=investigationSessionId(child.id);
      const {coordination,nextCheckAt,...reference}=wait;
      const {actionId}=coordination;
      child.investigation={parentWorkId:parent.id,parentVersion:parent.version+1,parentSessionId:parent.sessionId,parentRunId:original.id,operationId:wait.operationId,actionId,source:pin};
      this.#confirmWork(child,{kind:'host',source:'readonly-investigation'},true);
      this.#put('work',child);
      parent.wait={...reference,investigation:{workId:child.id,actionId,status:'pending'}};
      this.#saveWork(parent);
      this.#event('work.created',child,{kind:'host'},{investigation:child.investigation});
      this.#event('work.resolveWait',parent,actor,{action:'investigate',operationId:wait.operationId,actionId,version:parent.version,investigation:child.investigation,childWorkId:child.id});
      return parent;
    });
  }

  #investigationParent(work) {
    const ref=work.investigation, parent=this.#get('work',ref.parentWorkId);
    if(parent===null || parent.workspaceId!==work.workspaceId || parent.status!=='waiting' || parent.version!==ref.parentVersion || parent.sessionId!==ref.parentSessionId ||
      parent.wait?.kind!=='help' || parent.wait.operationId!==ref.operationId || parent.wait.source.runId!==ref.parentRunId ||
      parent.wait.investigation?.workId!==work.id || parent.wait.investigation.actionId!==ref.actionId || parent.wait.investigation.status!=='pending' ||
      this.#get('workspace',work.workspaceId)?.active!==true) return null;
    return parent;
  }

  canDispatchInvestigation(work,run) {
    const parent=this.#investigationParent(work);
    const authorization=work.authorization, consent=work.modelConsent;
    if(parent===null || run.workId!==work.id || run.sessionId!==work.sessionId || run.permissionPreset!==null || run.checks.length!==0 ||
      authorization?.autoAccept!==true || authorization.actor.kind!=='host' || authorization.actor.source!=='readonly-investigation' ||
      consent?.actor.kind!=='host' || consent.actor.source!=='readonly-investigation' || !approvedModel(parent,parent.model) ||
      fingerprint(run.model)!==fingerprint(parent.model)) return false;
    const source=this.#investigationSource(work.workspaceId,work.investigation.source);
    return source!==null && source.value===run.inputs.manifest;
  }

  #verifyInvestigation(work,run,reason,reportCallId) {
    if(reason!=='completed' || reportCallId===undefined || !this.canDispatchInvestigation(work,run)) return null;
    const candidate=run.reports.find(item=>item.source.callId===reportCallId);
    if(candidate===undefined || candidate.report.outputs.fact!==run.inputs.manifest) return null;
    const {turn,step,callId,sessionId,requestId}=candidate.source, observation=run.observation;
    if(observation?.admitted!==true || observation.completion?.reason!=='completed' || observation.completion.turn!==turn ||
      sessionId!==run.sessionId || requestId!==run.requestId) return null;
    const receipt=observation.reportReceipts.find(item=>item.turn===turn && item.step===step && item.callId===callId && item.isError===false && item.seq<observation.completion.endSeq);
    if(receipt===undefined) return null;
    return {workId:work.id,runId:run.id,sessionId,requestId,turn,step,callId,eventSeq:receipt.seq,resultVersion:work.version+1,source:work.investigation.source};
  }

  #returnInvestigation(work,run,verification) {
    const parent=this.#investigationParent(work);
    if(parent===null) return;
    const actor={kind:'host',source:'readonly-investigation'}, operationId=parent.wait.operationId, {actionId}=work.investigation;
    if(verification!==null) {
      const {source}=verification, information=run.outputs.fact;
      const handoff={actor,at:now(),actionId,information,investigation:verification,
        sources:[`Loom Work ${source.workId}, Run ${source.runId}, result ${source.resultVersion}, output ${source.output}`]};
      parent.wait={...parent.wait,investigation:{workId:work.id,actionId,status:'verified'},handoff};
      parent.status='queued';
    } else {
      parent.wait={...parent.wait,investigation:{workId:work.id,actionId,status:'failed'},nextCheckAt:now()};
    }
    this.#saveWork(parent);
    this.#event('work.investigationFinished',parent,actor,{operationId,actionId,childWorkId:work.id,runId:run.id,verification});
  }

  settleReport(runId,{callId,eventCursor,coordinate=false}) {
    text(callId,'报告调用ID');requireValue(Number.isSafeInteger(eventCursor) && eventCursor>=-1,'事件游标格式错误');
    return this.#transaction(()=>{
      const run=this.#required('run',runId),hash=fingerprint({callId,eventCursor});
      if(run.settleHash) {requireValue(run.settleHash===hash,'报告已有不同收口','CONFLICT');return run;}
      requireValue(['dispatching','accepted','running'].includes(run.status),'当前运行须先完成停止对账','INVALID_STATE');
      const candidate=run.reports.find(c=>c.source.callId===callId);
      requireValue(candidate && ['wait','uncertain','help'].includes(candidate.report.kind),'须选择等待、不确定或求助报告');
      const report=candidate.report,work=this.#required('work',run.workId);
      if(report.document) this.#appendDocument(work,run.id,'worker','执行报告',report.document);
      const previous=work.wait;
      const supplements=[...new Set([previous?.originalOperation?.information,...(previous?.supplements??[]),previous?.information].filter(value=>value!==undefined))];
      const followUp=report.kind==='uncertain'?report.uncertainty.followUp:undefined;
      const scheduled=report.kind==='wait' || followUp!==undefined;
      run.status=scheduled || report.kind==='help'?'waiting':'uncertain';work.status=scheduled || coordinate?'waiting':'paused';
      if(report.kind==='help') {
        const source={...candidate.source,runId,eventCursor};
        const originalOperation=previous?.kind==='help'?previous.originalOperation:previous?.remoteRef?previous:undefined;
        const original=originalOperation===undefined?{}:{remoteRef:originalOperation.remoteRef,originalOperation};
        work.wait={kind:'help',operationId:work.id,...original,help:report.help,source,
          ...(coordinate?{nextCheckAt:now()}:{missingInformation:report.help.missingInformation})};
      } else if(followUp) {
        const {operationId,remoteRef,reason}=report.uncertainty;
        work.wait={operationId,remoteRef,condition:reason,...followUp};
      } else if(coordinate && !scheduled) {
        const {missingInformation,...reference}=report.uncertainty;
        work.wait={...reference,nextCheckAt:now(),...(missingInformation?{pendingInformation:missingInformation}:{})};
      }
      else work.wait=report.kind==='wait'?report.wait:report.uncertainty;
      if(supplements.length) work.wait={...work.wait,supplements};
      run.wait=work.wait;
      run.summary=report.summary;run.reportCallId=callId;run.cursor=Math.max(run.cursor,eventCursor);run.finishedAt=now();run.settleHash=hash;
      this.#saveWork(work);this.#put('run',run);this.#event('run.reportSettled',run,{kind:'host'},{callId,eventCursor,status:run.status,kind:report.kind});return run;
    });
  }
  nextExternalWait(at=now(),workspaceId=null) {
    const row=this.#db.prepare(`SELECT w.body FROM works w JOIN workspaces p ON p.id=w.workspaceId
      WHERE w.status='waiting' AND json_extract(p.body,'$.active')=1
      AND json_type(p.body,'$.coordinationPaused') IS NOT 'true'
      AND (CASE WHEN ? IS NULL THEN json_extract(w.body,'$.wait.kind') IS NOT 'help' ELSE w.workspaceId=? END)
      AND julianday(${dueCoordinationSQL})<=julianday(?)
      ORDER BY julianday(${dueCoordinationSQL}),w.seq LIMIT 1`).get(workspaceId,workspaceId,at);
    return row===undefined ? null : recordBody('work',row);
  }
  claimExternalWait(workId,version,at=now()) {
    return this.#transaction(()=>{
      const work=this.#get('work',workId);
      if(work===null || work.status!=='waiting' || work.version!==version) return null;
      const project=this.#get('workspace',work.workspaceId);
      if(project?.active!==true || project.coordinationPaused) return null;
      if(!work.wait.nextCheckAt) return null;
      const previous=work.wait.coordination;
      const legacy=previous?.attempt>=maxCoordinationAttempts && previous.claimedAt===undefined;
      if(zonedTime((legacy?undefined:previous?.retryAt)??work.wait.nextCheckAt)>zonedTime(at)) return null;
      if(previous?.attempt>=maxCoordinationAttempts && !legacy) {
        this.#coordinationIncomplete(work,'interrupted');
        return null;
      }
      const actionId=previous?.actionId??randomUUID();
      const attempt=(previous?.attempt??0)+1;
      const retryAt=new Date(zonedTime(at)+Math.min(30*60000,60000*2**Math.min(attempt-1,5))).toISOString();
      work.wait={...work.wait,coordination:{...previous,actionId,attempt,retryAt,claimedAt:at}};
      this.#saveWork(work);
      this.#event('work.waitCoordination',work,{kind:'host'},{actionId,operationId:work.wait.operationId,version:work.version,sessionId:work.sessionId,attempt,retryAt});
      return work;
    });
  }
  finishCoordinationAttempt(claim,failure) {
    return this.#transaction(()=>{
      const work=this.#get('work',claim.id);
      if(work===null || work.status!=='waiting' || work.version!==claim.version) return null;
      if(work.wait.coordination.actionId!==claim.wait.coordination.actionId) return null;
      return this.#coordinationIncomplete(work,failure);
    });
  }
  #coordinationIncomplete(work,failure) {
    const {wait}=work,{coordination}=wait;
    wait.coordination={...coordination,failure};
    if(coordination.attempt>=maxCoordinationAttempts) {
      work.status='paused';
      const missingInformation=wait.help?.missingInformation??wait.pendingInformation;
      if(missingInformation) wait.missingInformation=missingInformation;
    }
    this.#saveWork(work);
    this.#event('work.coordinationIncomplete',work,{kind:'host'},
      {actionId:coordination.actionId,attempt:coordination.attempt,failure,status:work.status});
    return work;
  }
  reconcileInvestigations() {
    const rows=this.#db.prepare(`SELECT p.body FROM works p LEFT JOIN works c ON c.id=json_extract(p.body,'$.wait.investigation.workId')
      WHERE p.status='waiting' AND json_extract(p.body,'$.wait.investigation.status')='pending'
      AND (c.id IS NULL OR c.status NOT IN ('queued','dispatching','running','pause_requested','cancel_requested')
        OR json_extract(c.body,'$.investigation.parentVersion') IS NOT json_extract(p.body,'$.version'))`).all();
    if(rows.length===0) return;
    this.#transaction(()=>{
      for(const row of rows) {
        const work=recordBody('work',row);
        const {workId,actionId}=work.wait.investigation;
        work.wait.investigation.status='failed';
        work.wait.nextCheckAt=now();
        this.#saveWork(work);
        this.#event('work.investigationInterrupted',work,{kind:'host'},{childWorkId:workId,actionId});
      }
    });
  }
  wakeWaiting(at=now(),limit=20) {
    const due=zonedTime(at);requireValue(Number.isInteger(limit) && limit>0 && limit<=200,'唤醒条数须为1至200');
    return this.#transaction(()=>{
      const result=[];
      for(const row of this.#db.prepare(`SELECT w.body FROM works w LEFT JOIN workspaces p ON p.id=w.workspaceId
        WHERE w.status='waiting' AND json_extract(w.body,'$.wait.kind') IS NOT 'help'
          AND json_type(p.body,'$.coordinationPaused') IS NOT 'true' ORDER BY w.seq`).iterate()) {
        const work=JSON.parse(row.body);
        if(zonedTime(work.wait.nextCheckAt)>due) continue;
        work.status='queued';this.#saveWork(work);this.#event('work.woken',work,{kind:'host'},{wait:work.wait,at});result.push(work);
        if(result.length===limit) break;
      }
      return result;
    });
  }
  #revokeProjectCoordination(workspaceId,actor,timestamp) {
    const rows=this.#db.prepare(`SELECT body FROM works WHERE workspaceId=? AND status='waiting' AND (
      json_type(body,'$.wait.coordination')='object' OR json_extract(body,'$.wait.investigation.status')='pending') ORDER BY seq`).all(workspaceId);
    for(const row of rows) this.#saveRevokingCoordination(recordBody('work',row),actor,timestamp,'project-coordination-paused');
  }
  #saveRevokingCoordination(work,actor,timestamp,reason) {
    const {coordination,investigation}=work.wait,previousVersion=work.version;
    const pending=investigation?.status==='pending'?investigation:null;
    if(coordination===undefined && pending===null) return this.#saveWork(work);
    delete work.wait.coordination;
    if(pending!==null) {
      delete work.wait.investigation;
      work.wait.nextCheckAt??=timestamp;
      const child=this.#get('work',pending.workId);
      if(child?.status==='queued') {
        child.status='cancelled';this.#saveWork(child);
        this.#event('work.cancel',child,actor,{version:child.version,reason});
      }
    }
    this.#saveWork(work);
    this.#event('work.coordinationRevoked',work,actor,{version:work.version,previousVersion,reason,operationId:work.wait.operationId,
      actionId:pending?.actionId??coordination?.actionId,...(pending===null?{}:{childWorkId:pending.workId})});
    return work;
  }
  #reworkPreview(workId) {
    const work=this.#required('work',workId),seen=new Set([workId]),affected=[];
    const candidates=this.#db.prepare('SELECT body FROM works WHERE workspaceId=? ORDER BY seq').all(work.workspaceId).map(row=>JSON.parse(row.body));
    const consumers=candidates.filter(w=>w.resultRecovery!==undefined || w.wait!==null || !['queued','awaiting_model'].includes(w.status)).map(w=>{
      const pinned=w.resultRecovery?.runId ?? w.result?.runId;
      const row=pinned===undefined?this.#db.prepare('SELECT body FROM runs WHERE workId=? ORDER BY seq DESC LIMIT 1').get(w.id):null;
      const run=pinned===undefined?(row?JSON.parse(row.body):null):this.#required('run',pinned);
      return {workId:w.id,version:w.version,status:w.status,consumedResults:run?.consumedResults??[]};
    });
    let added=true;
    while(added) {
      added=false;
      for(const consumer of consumers) {
        if(seen.has(consumer.workId) || !consumer.consumedResults.some(c=>seen.has(c.workId))) continue;
        seen.add(consumer.workId);affected.push(consumer);added=true;
      }
    }
    const preview={workId,version:work.version,affected};return {...preview,impactToken:fingerprint(preview)};
  }
  previewRework(workId) { return this.#transaction(()=>this.#reworkPreview(workId),'DEFERRED'); }
  pendingControls() {
    return this.#db.prepare("SELECT body FROM controls WHERE status='pending' ORDER BY seq").all().map(r=>JSON.parse(r.body));
  }
  supersedeControl(controlId,detail=null) {
    return this.#transaction(()=>{
      const control=this.#required('control',controlId);
      if(control.status!=='pending') return control;
      control.status='superseded'; control.detail=detail; control.updatedAt=now();
      this.#event('control.superseded',control,{kind:'host'},{controlId,detail});
      return this.#put('control',control);
    });
  }
  ackSteer(controlId,{accepted,detail=null}) {
    requireValue(typeof accepted==='boolean','干预回执须明确实际接收状态');
    return this.#transaction(()=>{
      const control=this.#required('control',controlId);
      requireValue(control.kind==='steer','干预回执须对应steer控制','INVALID_STATE');
      if(control.status!=='pending') return control;
      control.attempts++; control.detail=detail; control.updatedAt=now();
      if(accepted) {control.status='acknowledged'; control.acknowledgedAt=now();}
      this.#event('control.ack',control,{kind:'host'},{controlId,accepted,detail});
      return this.#put('control',control);
    });
  }
  ackControl(controlId,{stopped,detail=null}) {
    requireValue(typeof stopped==='boolean','停止回执须明确实际停止状态');
    return this.#transaction(()=>{
      const control=this.#required('control',controlId);
      requireValue(['pause','cancel'].includes(control.kind),'停止回执须对应pause或cancel控制','INVALID_STATE');
      if(control.status!=='pending') return control;
      control.attempts++; control.detail=detail; control.updatedAt=now();
      if(stopped) {
        const run=this.#required('run',control.runId), work=this.#required('work',control.workId);
        const status=control.kind==='cancel'?'cancelled':'paused';
        run.status=status; run.stoppedAt=now();
        if(run.nativeFault) { run.nativeFault=null;run.diagnostic=null; }
        this.#put('run',run);
        work.status=status; this.#saveWork(work);
        control.status='acknowledged'; control.acknowledgedAt=now();
      }
      this.#event('control.ack',control,{kind:'host'},{controlId,stopped,detail});
      return this.#put('control',control);
    });
  }
  recoverableRuns() {
    return this.#db.prepare(`SELECT body FROM runs WHERE status IN ${activeRunSQL} ORDER BY seq`).all().map(r=>JSON.parse(r.body));
  }
  #transaction(fn,mode='IMMEDIATE') {
    this.#db.exec(`BEGIN ${mode}`);
    let committed=false;
    try { const value=fn(); this.#db.exec('COMMIT'); committed=true; return value; }
    finally { if(!committed) this.#db.exec('ROLLBACK'); }
  }
  #get(kind,id) {
    const row=this.#db.prepare(`SELECT body FROM ${tables[kind]} WHERE id=?`).get(id);
    return row ? recordBody(kind,row) : null;
  }
  #put(kind, value) {
    if(kind==='work' && value.sessionId!==null && !['accepted','cancelled','failed'].includes(value.status)) {
      const owned=this.#db.prepare(`SELECT id FROM works WHERE json_extract(body,'$.sessionId')=?
        AND status NOT IN ('accepted','cancelled','failed') AND id!=?`).get(value.sessionId,value.id);
      requireValue(!owned,'会话已由其他任务使用','SESSION_BUSY');
    }
    this.#db.prepare(`INSERT INTO ${tables[kind]}(id,workspaceId,workflowId,workId,status,body) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET workspaceId=excluded.workspaceId,workflowId=excluded.workflowId,
      workId=excluded.workId,status=excluded.status,body=excluded.body`).run(
      value.id,value.workspaceId??null,value.workflowId??null,value.workId??null,value.status??null,JSON.stringify(value));
    return value;
  }
  #workspace(id) {
    const workspace=typeof id==='string'?this.#get('workspace',id):null;
    requireValue(workspace && workspace.active,'须选择原生工作区','WORKSPACE_REQUIRED');
    return workspace;
  }
  syncWorkspaces(items) {
    requireValue(Array.isArray(items),'工作区列表须为数组');
    requireValue(items.every(item=>item && typeof item==='object'),'工作区记录格式错误');
    requireValue(new Set(items.map(item=>item.workspaceId)).size===items.length,'工作区ID须唯一');
    return this.#transaction(()=>{
      const existing=new Map(this.#db.prepare('SELECT id,body FROM workspaces').all().map(row=>[row.id,JSON.parse(row.body)]));
      for(const item of items) {
        const {workspaceId,path,title}=item;
        text(workspaceId,'工作区ID'); text(path,'工作区路径'); text(title,'工作区标题');
        const previous=existing.get(workspaceId);
        existing.delete(workspaceId);
        if(previous?.active===true && previous.path===path && previous.title===title) continue;
        this.#put('workspace',{...(previous??{id:workspaceId,workspaceId,knowledge:''}),path,title,active:true,version:previous?previous.version+1:1});
      }
      for(const previous of existing.values()) {
        if(previous.active) this.#put('workspace',{...previous,active:false,version:previous.version+1});
      }
    });
  }
  #appendDocument(work,runId,role,title,document) {
    const meta={id:randomUUID(),role,title,runId,createdAt:now()};
    this.#db.prepare('INSERT INTO work_documents(id,workId,body) VALUES(?,?,?)').run(meta.id,work.id,JSON.stringify({...meta,...document}));
    work.documents.push(meta);
  }
  getDocument(workId,documentId) {
    if(typeof workId!=='string' || typeof documentId!=='string') return null;
    const row=this.#db.prepare('SELECT body FROM work_documents WHERE id=? AND workId=?').get(documentId,workId);
    return row?JSON.parse(row.body):null;
  }
  getWorkspace(id) { return this.#get('workspace',id); }
  getWork(id) { return this.#get('work',id); }
  findIntentContinuation(requestId,sessionId) {
    if(typeof requestId!=='string') return null;
    const row=this.#db.prepare(`SELECT body FROM intents WHERE json_extract(body,'$.continuation.requestId')=? AND json_extract(body,'$.continuation.sessionId')=?`).get(requestId,sessionId);
    return row ? recordBody('intent',row) : null;
  }
  getIntent(id) { return this.#get('intent',id); }
  prepareIntentContinuation(input,sessionId,cursor=-1,replaceRequestId) {
    return this.#transaction(()=>{
      const intent=this.#required('intent',input.intentId);
      this.#workspace(input.workspaceId);
      if(intent.workspaceId===input.workspaceId && intent.continuation && intent.continuation.requestId!==replaceRequestId &&
         (input.expectedVersion===intent.version || input.expectedVersion===intent.continuation.expectedVersion)) return intent;
      this.#version({...intent,version:intent.version??1},input,true);
      requireValue(intent.status==='pending','请求已关联工作','CONFLICT');
      requireValue(!intent.continuation || intent.continuation.requestId===replaceRequestId,'总控还在处理原项目，请等原对话回复后再变更项目','CONFLICT');
      if(intent.workspaceId!==input.workspaceId) {
        intent.workspaceId=input.workspaceId;
        intent.projectSelection={actor:{kind:'user'},at:now()};
      }
      intent.version=input.expectedVersion+1;
      delete intent.dispatchIssue;
      intent.continuation={sessionId,requestId:randomUUID(),cursor,expectedVersion:input.expectedVersion};
      return this.#put('intent',intent);
    });
  }
  moveIntentContinuation(intentId,previous,sessionId,cursor) {
    return this.#transaction(()=>{
      const intent=this.#required('intent',intentId);
      const current=intent.continuation;
      requireValue(intent.status==='pending' && current?.requestId===previous.requestId && current.sessionId===previous.sessionId && !current.acceptedAt,
        '请求已变化，请重新打开后继续','CONFLICT');
      intent.continuation={...current,sessionId,cursor};
      return this.#put('intent',intent);
    });
  }
  acceptIntentContinuation(intentId,requestId,sessionId) {
    return this.#transaction(()=>{
      const intent=this.#required('intent',intentId);
      requireValue(intent.continuation?.requestId===requestId && intent.continuation.sessionId===sessionId,'请求已变化，请重新打开后继续','CONFLICT');
      if(!intent.continuation.acceptedAt) {
        intent.continuation.acceptedAt=now();
        return this.#put('intent',intent);
      }
      return intent;
    });
  }
  getWorkForSession(sessionId) {
    text(sessionId,'会话ID');
    const row=this.#db.prepare(`SELECT body FROM works WHERE json_extract(body,'$.sessionId')=?
      ORDER BY status NOT IN ('accepted','cancelled','failed') DESC,seq DESC LIMIT 1`).get(sessionId);
    return row?recordBody('work',row):null;
  }
  getWorkflow(id) { return this.#get('workflow',id); }
  #useProgress(use) {
    const progress={total:0,completed:0,interaction:0,pending:0};
    for(const row of this.#db.prepare(`SELECT ${workCategorySQL} category,COUNT(*) count FROM works
      WHERE json_extract(body,'$.useId')=? GROUP BY category`).all(use.id)) {
      progress[row.category]=row.count;progress.total+=row.count;
    }
    return {...use,progress};
  }
  getUse(id) { const use=this.#get('use',id);return use?this.#useProgress(use):null; }
  getRun(id) { return this.#get('run',id); }
  #settings() {
    const row=this.#db.prepare('SELECT body FROM settings WHERE id=1').get();
    return {version:0,permissionPreset:null,busAutoStart:true,busSkills:[...DEFAULT_BUS_SKILLS],roleModels:{bus:null,review:null,worker:null,acceptance:null},context:{debug:false},...(row && JSON.parse(row.body))};
  }
  getSettings() {
    const settings=this.#settings();
    settings.roleModels.review??=settings.roleModels.bus;
    return settings;
  }
  query({kind,workspaceId,workflowId,workId,useId,legacy=false,status,categories,after,limit=50,includeDecision=false}) {
    if(kind==='rework') return this.previewRework(workId);
    requireValue(Object.hasOwn(tables,kind),'查询类型错误');
    requireValue(Number.isInteger(limit) && limit>=1 && limit<=200,'分页条数须为1至200');
    if(categories!==undefined) {
      requireValue(kind==='work' && Array.isArray(categories),'工作分类须用于work查询且为数组');
      const order=['pending','completed','interaction'];
      requireValue([...categories].every(category=>order.includes(category)),'工作分类错误');
      categories=order.filter(category=>categories.includes(category));
    }
    const filters={kind,workspaceId,workflowId,workId,useId,legacy,status,categories}, key=fingerprint(filters);
    const where=[], params=[];
    for(const [name,value] of Object.entries({workspaceId,workflowId,workId,status})) {
      if(value===undefined) continue;
      requireValue(value===null || typeof value==='string','查询条件须为文字或null');
      const column=(kind==='work' && name==='workId') || (kind==='workflow' && name==='workflowId')?'id':name;
      if(value===null) where.push(`${column} IS NULL`);
      else {where.push(`${column}=?`); params.push(value);}
    }
    if(kind==='workflow' && legacy!=='all') {
      requireValue(typeof legacy==='boolean','legacy须为布尔值或all');
      where.push(legacy?"status='legacy'":"status!='legacy'");
    }
    if(useId!==undefined) {
      text(useId,'使用ID');where.push(kind==='use'?'id=?':"json_extract(body,'$.useId')=?");params.push(useId);
    }
    if(categories!==undefined) {
      where.push(`(${workCategorySQL}) IN (${categories.map(()=>'?').join(',')})`);
      params.push(...categories);
    }
    let last=0, upper;
    if(after!==undefined && after!==null) {
      requireValue(typeof after==='string','分页游标格式错误','INVALID_CURSOR');
      const match=/^v1\.(\d+)\.(\d+)\.([a-f0-9]{64})$/.exec(after);
      requireValue(match && match[3]===key,'分页游标与查询条件不符','INVALID_CURSOR');
      last=Number(match[1]); upper=Number(match[2]);
      requireValue(Number.isSafeInteger(last) && Number.isSafeInteger(upper) && last<=upper,'分页游标范围错误','INVALID_CURSOR');
    }
    return this.#transaction(()=>{
      upper??=this.#db.prepare(`SELECT COALESCE(MAX(seq),0) upper FROM ${tables[kind]}`).get().upper;
      const predicate=[...where,'seq<=?'].join(' AND ');
      const {total}=this.#db.prepare(`SELECT COUNT(*) total FROM ${tables[kind]} WHERE ${predicate}`).get(...params,upper);
      const decisions=kind==='work' && includeDecision===true;
      const rows=this.#db.prepare(`SELECT seq,body${decisions?`,${workDecisionSQL} AS decision`:''} FROM ${tables[kind]} WHERE ${predicate} AND seq>? ORDER BY seq LIMIT ?`).all(...params,upper,last,limit+1);
      const page=rows.slice(0,limit);
      return {items:page.map(row=>{const value=recordBody(kind,row);return kind==='use'?this.#useProgress(value):value;}),total,
        ...(decisions?{decisions:page.map(row=>row.decision)}:{}),
        nextCursor:rows.length>limit?`v1.${page.at(-1).seq}.${upper}.${key}`:null};
    },'DEFERRED');
  }
  #commandIdentity(input,actor,coordinatorSessionId,requestOrigin) {
    requireValue(actor && ['user','agent'].includes(actor.kind),'调用身份须为user或agent','FORBIDDEN');
    requireValue(input && typeof input==='object','命令格式错误');
    if(isUserCleanupCommand(input.type)) requireValue(actor.kind==='user','取消提案或删除记录须由用户提交','FORBIDDEN');
    if(input.type==='work.retryAcceptance' || input.type==='work.completeResult') requireValue(actor.kind==='user','结果处理须由用户提交','FORBIDDEN');
    if(input.type==='workspace.setCoordinationPaused') requireValue(actor.kind==='user','项目协调须由用户暂停或恢复','FORBIDDEN');
    if(['work.addReport','work.resolveWait'].includes(input.type)) requireValue(actor.kind==='agent' && typeof coordinatorSessionId==='string' &&
      actor.sessionId===coordinatorSessionId,'此操作仅供当前总控会话使用','FORBIDDEN');
    actor={kind:actor.kind,...(actor.sessionId===undefined?{}:{sessionId:text(actor.sessionId,'会话ID')})};
    if(input.idempotencyKey!==undefined) text(input.idempotencyKey,'幂等键');
    const origin=requestOrigin===undefined?undefined:{sessionId:requestOrigin.sessionId,messageId:requestOrigin.messageId};
    const key=input.idempotencyKey===undefined || origin===undefined ? input.idempotencyKey : `loom-dispatch:${fingerprint({key:input.idempotencyKey,origin})}`;
    return {actor,key,hash:fingerprint({input,actor,origin})};
  }
  #replayCommand({key,hash}) {
    if(key===undefined) return undefined;
    const previous=this.#db.prepare('SELECT fingerprint,result FROM commands WHERE key=?').get(key);
    if(!previous) return undefined;
    requireValue(previous.fingerprint===hash,'幂等键已用于其他命令或身份','CONFLICT');
    return JSON.parse(previous.result);
  }
  replayCommand(input,actor,requestOrigin) {
    return this.#replayCommand(this.#commandIdentity(input,actor,undefined,requestOrigin));
  }
  command(effectiveInput,actor,{identityInput=effectiveInput,coordinatorSessionId,busLaunch,waitEvidence=[],dispatchEvidence,requestOrigin,acceptanceEvidence}={}) {
    const identity=this.#commandIdentity(identityInput,actor,coordinatorSessionId,requestOrigin), input=effectiveInput;
    requireValue(input && typeof input==='object','命令格式错误');
    requireValue(input.type===identityInput.type,'命令类型与原始请求不符');
    actor=identity.actor;
    return this.#transaction(()=>{
      const previous=this.#replayCommand(identity);
      if(previous!==undefined) return previous;
      if(dispatchEvidence) requireValue(!this.#dispatchExists(dispatchEvidence.request),'当前请求已有派发，请查询已有工作','CONFLICT');
      const value=this.#execute(input,actor,busLaunch,waitEvidence,dispatchEvidence,requestOrigin,acceptanceEvidence),target=value.use??value.workflow??value;
      if(dispatchEvidence) {
        const intentId=dispatchEvidence.request.intentId ?? this.#intentForOrigin(dispatchEvidence.request)?.id;
        if(intentId) this.#linkIntent(intentId,target.workspaceId,value.use?'use':'work',target.id);
      }
      const deleted=input.type==='use.delete' || input.type==='work.delete';
      const result=deleted?{id:target.id,deleted:true}:value;
      if(deleted) this.#event(input.type,target,actor,{version:target.version});
      else if(input.type==='work.addReport') this.#event(input.type,target,actor,{version:target.version,runId:input.runId,documentId:target.documents.at(-1).id});
      else if(input.type==='work.resolveWait') {
        const {operationId,handoff,condition,checkMethod,nextCheckAt,missingInformation}=target.wait;
        this.#event(input.type,target,actor,{version:target.version,operationId,action:input.action,sources:handoff.sources,
          ...(handoff.actionId===undefined?{}:{actionId:handoff.actionId}),
          ...(handoff.evidence===undefined?{}:{evidence:handoff.evidence}),
          ...(input.action==='continue'?{information:handoff.information}:input.action==='ask'?{missingInformation}:{condition,checkMethod,nextCheckAt})});
      }
      else this.#event(input.type,target,actor,{version:target.version??null,
        ...(input.type==='workspace.setCoordinationPaused'?{coordinationPaused:target.coordinationPaused}:{}),
        ...(target.result?.acceptance?{acceptance:target.result.acceptance}:{}),
        ...(target.modelConsent?{modelConsent:target.modelConsent}:{}),
        ...(target.checksConsent?{checksConsent:target.checksConsent}:{}),
        ...(target.authorization?{authorization:target.authorization}:{})});
      if(identity.key!==undefined) this.#db.prepare('INSERT INTO commands VALUES(?,?,?)').run(identity.key,identity.hash,JSON.stringify(result));
      return result;
    });
  }
  #event(type,target,actor,detail={}) {
    return this.#put('event',{id:randomUUID(),type,workspaceId:target.workspaceId??null,
      workflowId:target.workflowId??(type.startsWith('workflow.')?target.id:null),
      workId:target.workId??(type.startsWith('work.')?target.id:null),
      useId:target.useId??(type.startsWith('use.') || type==='workflow.start'?target.id:null),
      actor,detail,createdAt:now()});
  }
  #required(kind,id) {
    text(id,`${kind} ID`);
    const value=this.#get(kind,id);
    requireValue(value,`${kind}记录不存在`,'NOT_FOUND');
    return value;
  }
  #version(value,input,required=false) {
    requireValue((!required && input.expectedVersion===undefined) || input.expectedVersion===value.version,'记录版本已变化，请刷新后重试','CONFLICT');
  }
  checkDeletion({kind,id}) {
    requireValue(kind==='work' || kind==='use','删除对象须为工作或本次提案');
    return this.#deletionBlock(kind,this.#required(kind,id));
  }
  #deletionBlock(kind,record) {
    const {id,workspaceId}=record, references=[];
    const state=message=>({code:'INVALID_STATE',message,references});
    if(kind==='use') {
      if(!['proposed','cancelled'].includes(record.status) || record.workIds.length || this.#db.prepare("SELECT 1 FROM works WHERE json_extract(body,'$.useId')=?").get(id))
        return state('本次提案已生成工作，请从工作详情逐项处理。');
    } else {
      if(['dispatching','running','pause_requested','cancel_requested'].includes(record.status) || this.#db.prepare(`SELECT 1 FROM runs WHERE workId=? AND status IN ${activeRunSQL}`).get(id))
        return state('请先停止执行并等待停止回执，再删除工作。');
      if(this.#db.prepare("SELECT 1 FROM controls WHERE workId=? AND status='pending'").get(id)) return state('请等待控制回执后再删除工作。');
      const works=this.#db.prepare(`WITH users(id) AS (
        SELECT w.id FROM works w WHERE w.workspaceId=$workspace AND w.id!=$id AND (
          EXISTS(SELECT 1 FROM json_each(w.body,'$.dependsOn') d WHERE d.value=$id) OR
          EXISTS(SELECT 1 FROM json_each(w.body,'$.inputs') i WHERE i.value->>'kind'='result' AND i.value->>'workId'=$id))
        UNION SELECT r.workId FROM runs r, json_each(r.body,'$.consumedResults') c
          WHERE r.workspaceId=$workspace AND r.workId!=$id AND c.value->>'workId'=$id)
        SELECT 'work' AS kind,users.id,json_extract(w.body,'$.title') AS title FROM users LEFT JOIN works w ON w.id=users.id ORDER BY w.seq`).all({workspace:workspaceId,id});
      const workflows=this.#db.prepare(`SELECT 'workflow' AS kind,id,json_extract(body,'$.title') AS title FROM workflows
        WHERE workspaceId=? AND EXISTS(SELECT 1 FROM json_each(body,'$.sourceWorkIds') WHERE value=?) ORDER BY seq`).all(workspaceId,id);
      references.push(...works,...workflows);
    }
    const target=kind==='work'?'workId':"json_extract(body,'$.useId')";
    references.push(...this.#db.prepare(`SELECT 'intent' AS kind,id,json_extract(body,'$.text') AS title FROM intents WHERE ${target}=? ORDER BY seq`).all(id));
    return references.length ? {code:'INVALID_DEPENDENCY',message:'以下记录仍引用此项，暂时无法删除。',references} : null;
  }
  #allowDeletion(kind,record) {
    const block=this.#deletionBlock(kind,record);
    if(block) fail(block.code,block.message,{references:block.references});
  }
  #saveWork(work) {
    work.version++; work.updatedAt=now();
    return this.#put('work',work);
  }
  #execution(input) {
    const settings=this.#settings(),model=input.model===undefined?settings.roleModels.worker:input.model;
    const permissionPreset=input.permissionPreset===undefined?settings.permissionPreset:input.permissionPreset;
    requireValue(input.autoAccept===undefined || typeof input.autoAccept==='boolean','自动验收须为布尔值');
    return {model:model===null?null:modelSchema(model),permissionPreset:permissionPreset===null?null:text(permissionPreset,'执行权限预设'),autoAccept:input.autoAccept??false};
  }
  #newWork(input) {
    bounded({inputs:input.inputs??{},outputs:input.outputs??[]});
    const execution=this.#execution(input),timestamp=now();
    return {id:randomUUID(),workspaceId:input.workspaceId,workflowId:input.workflowId??null,stageId:null,useId:null,
      title:input.title,description:input.description??'',scope:input.scope??'工作区内的当前任务',status:'awaiting_model',version:1,
      model:execution.model,modelRevision:execution.model?1:0,modelConsent:null,sessionId:input.sessionId??null,dependsOn:[...(input.dependsOn??[])],
      gate:input.manualGate?{required:true,released:false,release:null}:null,checks:checksSchema(input.checks),checksRevision:1,checksConsent:null,
      inputs:inputsSchema(input.inputs,'work'),outputs:declarations(input.outputs),documents:[],permissionPreset:execution.permissionPreset,
      authorization:null,wait:null,inputChanges:[],createdAt:timestamp,updatedAt:timestamp,result:null};
  }
  #confirmWork(work,actor,autoAccept) {
    requireValue(work.model,'须选择本次模型');
    work.modelConsent={modelRevision:work.modelRevision,model:work.model,actor,at:now()};
    if(actor.kind==='user') work.checksConsent={checksRevision:work.checksRevision,checks:work.checks,checksHash:createHash('sha256').update(JSON.stringify(work.checks)).digest('hex'),actor,at:now()};
    work.authorization={autoAccept,actor,at:now(),workVersion:work.version,permissionPreset:work.permissionPreset};
    if(work.status!=='paused') work.status='queued';
  }
  #materializeUse(use,actor,timestamp) {
    const definition=use.definitionSnapshot,ids=new Map(definition.stages.map(stage=>[stage.id,randomUUID()]));
    const dependencies=new Set(definition.stages.flatMap(stage=>stage.dependsOn));
    const works=definition.stages.map(stage=>{
      const inputs=Object.fromEntries(Object.entries(stage.inputs).map(([name,ref])=>[name,ref.kind==='value'?ref:ref.kind==='parameter'?
        {kind:'value',value:readPath(use.parameters,ref.path).value}:{kind:'result',workId:ids.get(ref.stageId),output:ref.output,path:ref.path}]));
      const work=this.#newWork({workspaceId:use.workspaceId,workflowId:use.workflowId,title:stage.title,description:stage.instructions,
        scope:stage.scope,model:use.execution.model,permissionPreset:use.execution.permissionPreset,checks:stage.checks,inputs,outputs:stage.outputs,manualGate:stage.manualGate});
      work.id=ids.get(stage.id);work.useId=use.id;work.stageId=stage.id;
      work.definitionSnapshot={description:definition.description,knowledge:definition.knowledge};
      if(use.dispatchEvidence) work.dispatchEvidence={...use.dispatchEvidence,stageId:stage.id,
        sources:use.dispatchEvidence.sources.filter(source=>source.stageId===undefined || source.stageId===stage.id)};
      work.dependsOn=stage.dependsOn.map(id=>ids.get(id));
      const verifiedHandoff=actor.kind==='host' && dependencies.has(stage.id) && (stage.outputs.some(output=>output.required) || stage.checks.length>0);
      this.#confirmWork(work,actor,use.execution.autoAccept || verifiedHandoff);this.#put('work',work);
      this.#event('work.create',work,actor,{version:work.version});return work;
    });
    use.confirmation={actor,at:timestamp,proposalVersion:use.version};use.status='confirmed';use.version++;use.updatedAt=timestamp;
    use.workIds=works.map(w=>w.id);use.stageWorkIds=Object.fromEntries(ids);this.#put('use',use);
    return {use:this.#useProgress(use),works};
  }
  #autoStart(input,actor,launch,execution,checks) {
    if(!launch || actor.kind!=='agent' || actor.sessionId!==launch.sessionId || input.reviewRequired===true || input.sessionId || execution.autoAccept || checks.some(check=>check.kind==='command')) return null;
    const settings=this.#settings();
    if(!settings.busAutoStart || settings.version!==launch.settingsVersion || execution.model===null || fingerprint(execution.model)!==fingerprint(launch.model) || execution.permissionPreset!==settings.permissionPreset) return null;
    return {kind:'host',source:'bus-auto-start',sessionId:actor.sessionId,settingsVersion:settings.version};
  }
  #intentForOrigin({sessionId,messageId}) {
    const row=this.#db.prepare(`SELECT body FROM intents WHERE json_extract(body,'$.origin.sessionId')=? AND json_extract(body,'$.origin.messageId')=?`).get(sessionId,messageId);
    return row ? recordBody('intent',row) : null;
  }
  #dispatchExists({sessionId,messageId}) {
    return Boolean(this.#db.prepare(`SELECT id FROM uses WHERE json_extract(body,'$.dispatchEvidence.request.sessionId')=? AND json_extract(body,'$.dispatchEvidence.request.messageId')=?
      UNION ALL SELECT id FROM works WHERE json_extract(body,'$.useId') IS NULL AND json_extract(body,'$.dispatchEvidence.request.sessionId')=? AND json_extract(body,'$.dispatchEvidence.request.messageId')=? LIMIT 1`)
      .get(sessionId,messageId,sessionId,messageId));
  }
  #checkDispatchDefinition(evidence,definition,adHoc) {
    requireValue(evidence.sources.every(source=>source.stageId===undefined || definition.stages.some(stage=>stage.id===source.stageId)),
      '查证引用对应的步骤不存在','DISPATCH_SOURCE_INVALID');
    requireValue(definition.stages.every(stage=>evidence.requiredSourceIds.every(id=>evidence.sources.some(source=>source.id===id &&
      (source.stageId===undefined || source.stageId===stage.id)))),'每个步骤须采用本项目的必读依据','DISPATCH_EVIDENCE_REQUIRED');
    if(adHoc && evidence.sources.length) {
      requireValue(definition.stages.every(stage=>stage.instructions.trim() && stage.outputs.some(output=>output.required && output.evidence)),
        '每个基于项目依据的步骤需要完成条件和至少一个带 file 或 source 证据的必需输出','DISPATCH_OUTCOME_REQUIRED');
    }
  }
  #linkIntent(id,workspaceId,kind,targetId) {
    const intent=this.#required('intent',id);
    if(intent.status==='resolved') {
      requireValue(intent.workspaceId===workspaceId && intent[`${kind}Id`]===targetId,'意图已关联其他目标','CONFLICT');return intent;
    }
    requireValue(intent.workspaceId===null || intent.workspaceId===workspaceId,'须沿用用户指定的项目','WORKSPACE_MISMATCH');
    intent.status='resolved';intent.workspaceId=workspaceId;intent[`${kind}Id`]=targetId;intent.resolvedAt=now();
    delete intent.dispatchIssue;
    intent.version=(intent.version??1)+1;
    return this.#put('intent',intent);
  }
  #execute(input, actor, busLaunch, waitEvidence, dispatchEvidence, requestOrigin, acceptanceEvidence) {
    const timestamp=now();
    if(input.reviewRequired!==undefined) requireValue(typeof input.reviewRequired==='boolean','先审阅须为布尔值');
    if(input.type==='work.resolveWait') {
      const work=this.#required('work',input.workId);this.#version(work,input,true);
      requireValue(work.status==='waiting' && work.wait?.coordination && work.wait.operationId===input.operationId,'外部等待已变化','CONFLICT');
      this.#workspace(work.workspaceId);
      const fields={continue:['information'],ask:['missingInformation'],wait:['condition','nextCheckAt','checkMethod']};
      requireValue(Object.hasOwn(fields,input.action),'请选择继续、复查或补充信息');
      requireValue(Object.keys(input).every(key=>['type','workId','expectedVersion','operationId','idempotencyKey','sources','action',...fields[input.action]].includes(key)),'外部等待协调参数无效');
      requireValue(Array.isArray(input.sources) && input.sources.length>=1 && input.sources.length<=12,'请记录已查来源');
      const sources=input.sources.map(value=>text(value,'线索来源'));
      requireValue(sources.every(value=>Buffer.byteLength(value)<=512),'线索来源超过512字节');
      const {coordination,nextCheckAt,missingInformation,pendingInformation,attempted,handoff,...reference}=work.wait;
      const evidence={actor,at:timestamp,sources,...(coordination.actionId===undefined?{}:{actionId:coordination.actionId}),
        ...(waitEvidence.length===0?{}:{evidence:waitEvidence})};
      if(input.action==='continue') {
        const information=text(input.information,'交接线索');requireValue(Buffer.byteLength(information)<=8192,'交接线索超过8KiB');
        work.wait={...reference,handoff:{...evidence,information}};work.status='queued';
      } else if(input.action==='ask') {
        const question=text(input.missingInformation,'待补信息');requireValue(Buffer.byteLength(question)<=2048,'待补信息超过2KiB');
        work.wait={...reference,attempted:sources.join('；'),missingInformation:question,handoff:evidence};work.status='paused';
      } else {
        const condition=text(input.condition,'完成条件'),checkMethod=text(input.checkMethod,'核对方法');
        const due=zonedTime(input.nextCheckAt),current=Date.now();
        requireValue(due>current && due-current<=30*24*60*60*1000,'恢复时间须在未来30天内');
        requireValue(Buffer.byteLength(condition)+Buffer.byteLength(checkMethod)<=4096,'复查说明超过4KiB');
        work.wait={...reference,condition,checkMethod,nextCheckAt:input.nextCheckAt,handoff:evidence};
      }
      return this.#saveWork(work);
    }
    if(input.type==='work.addReport') {
      bounded(input);
      requireValue(Object.keys(input).every(k=>['type','workId','runId','expectedVersion','idempotencyKey','title','document'].includes(k)),'补充报告格式错误');
      const work=this.#required('work',input.workId),run=this.#required('run',input.runId);
      requireValue(run.workId===work.id,'报告运行不属于该工作','NOT_FOUND');this.#version(work,input,true);
      text(input.title,'报告标题');documentSchema(input.document);
      this.#appendDocument(work,run.id,'coordinator',input.title,input.document);
      return this.#saveWork(work);
    }
    if(input.type==='workspace.setCoordinationPaused') {
      requireValue(Object.keys(input).every(key=>['type','workspaceId','paused','expectedVersion','idempotencyKey'].includes(key)) &&
        typeof input.paused==='boolean','项目协调暂停须为布尔值');
      const project=this.#workspace(input.workspaceId);this.#version(project,input,true);
      if(project.coordinationPaused===input.paused) return project;
      project.coordinationPaused=input.paused;project.version++;project.updatedAt=timestamp;
      if(input.paused) this.#revokeProjectCoordination(project.id,actor,timestamp);
      return this.#put('workspace',project);
    }
    if(['workspace.setKnowledge','workflow.setKnowledge'].includes(input.type)) {
      const kind=input.type.startsWith('workspace.')?'workspace':'workflow';
      const target=this.#required(kind,input[`${kind}Id`]); this.#version(target,input);
      if(kind==='workflow') requireValue(target.status==='available','历史来源只读','INVALID_STATE');
      requireValue(typeof input.knowledge==='string','共享知识须为文字');
      target.knowledge=input.knowledge; target.version++; target.updatedAt=timestamp;
      return this.#put(kind,target);
    }
    if(input.type==='settings.update') {
      requireValue(actor.kind==='user','设置须由用户修改','FORBIDDEN');
      const settings=this.#settings(); this.#version(settings,input);
      if(input.busSkills!==undefined) {
        requireValue(Array.isArray(input.busSkills) && input.busSkills.every(name=>typeof name==='string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)),'总控技能须为 DSH 技能名称列表');
        settings.busSkills=[...new Set(input.busSkills)];
      }
      if(input.busAutoStart!==undefined) {
        requireValue(typeof input.busAutoStart==='boolean','总控发布后自动执行须为布尔值');
        settings.busAutoStart=input.busAutoStart;
      }
      if(input.permissionPreset!==undefined) {
        settings.permissionPreset=input.permissionPreset===null?null:text(input.permissionPreset,'执行权限预设');
      }
      if(input.roleModels!==undefined) {
        requireValue(input.roleModels && typeof input.roleModels==='object' && !Array.isArray(input.roleModels),'角色模型须为对象');
        for(const [role,value] of Object.entries(input.roleModels)) {
          requireValue(['bus','review','worker','acceptance'].includes(role),'角色名称错误');
          settings.roleModels[role]=value===null?null:modelSchema(value);
        }
      }
      if(input.context!==undefined) {
        requireValue(input.context && typeof input.context==='object' && !Array.isArray(input.context),'上下文设置须为对象');
        if(input.context.debug!==undefined) requireValue(typeof input.context.debug==='boolean','debug须为布尔值');
        settings.context={...settings.context,...input.context};
      }
      settings.version++;
      this.#db.prepare('INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(settings));
      return this.getSettings();
    }
    if(input.type==='intent.defer') {
      requireValue(actor.kind==='agent' && requestOrigin && requestOrigin.sessionId===actor.sessionId,'须在原总控请求中保留派发查证问题','FORBIDDEN');
      const workspace=this.#workspace(input.workspaceId);
      requireValue(requestOrigin.workspaceId===undefined || requestOrigin.workspaceId===workspace.id,'须沿用原请求所属项目','WORKSPACE_MISMATCH');
      requireValue(['no_match','forbidden','unavailable','ambiguous'].includes(input.reason),'请选择查证问题原因');
      const message=text(input.message,'查证问题');requireValue(message.length<=400,'查证问题最多400字符');
      requireValue(!this.#dispatchExists(requestOrigin),'当前请求已有派发，请查询已有工作','CONFLICT');
      const existing=requestOrigin.intentId? this.#required('intent',requestOrigin.intentId):this.#intentForOrigin(requestOrigin);
      const intent=existing??{id:randomUUID(),text:requestOrigin.text,status:'pending',version:0,createdAt:timestamp,actor,
        origin:{sessionId:actor.sessionId,messageId:requestOrigin.messageId},workspaceId:workspace.id};
      requireValue(intent.status==='pending' && intent.workspaceId===workspace.id,'请继续处理同一项目的待办请求','CONFLICT');
      intent.dispatchIssue={reason:input.reason,message,at:timestamp};
      intent.version++;
      return this.#put('intent',intent);
    }
    if(input.type==='intent.create') {
      return this.#put('intent',{id:randomUUID(),text:text(input.text,'意图'),workspaceId:null,status:'pending',version:1,createdAt:timestamp,actor});
    }
    if(input.type==='intent.assignProject') {
      requireValue(actor.kind==='user','项目归属须由用户指定','FORBIDDEN');
      const intent=this.#required('intent',input.intentId);this.#workspace(input.workspaceId);
      this.#version({...intent,version:intent.version??1},input,true);
      requireValue(intent.status==='pending','请求已关联工作','CONFLICT');
      requireValue(!intent.continuation || intent.workspaceId===input.workspaceId,'请通过继续处理变更项目','CONFLICT');
      intent.workspaceId=input.workspaceId;intent.version=input.expectedVersion+1;
      intent.projectSelection={actor,at:timestamp};
      return this.#put('intent',intent);
    }
    if(input.type==='intent.resolve') {
      this.#workspace(input.workspaceId);
      requireValue((input.workId!==undefined)!==(input.useId!==undefined),'须指定一个工作或使用目标');
      const kind=input.workId!==undefined?'work':'use',id=input[`${kind}Id`],target=this.#required(kind,id);
      requireValue(target.workspaceId===input.workspaceId,'意图目标须同项目','WORKSPACE_MISMATCH');
      return this.#linkIntent(input.intentId,input.workspaceId,kind,id);
    }
    if(input.type==='workflow.create') {
      this.#workspace(input.workspaceId);
      const definition=definitionSchema(Object.fromEntries(['title','description','knowledge','parameters','stages'].filter(k=>input[k]!==undefined).map(k=>[k,input[k]])));
      if(input.sourceWorkIds!==undefined) {
        requireValue(Array.isArray(input.sourceWorkIds) && input.sourceWorkIds.length>0 && new Set(input.sourceWorkIds).size===input.sourceWorkIds.length,'来源工作须为唯一ID数组');
        for(const id of input.sourceWorkIds) {
          const work=this.#required('work',id);
          requireValue(work.workspaceId===input.workspaceId,'来源工作须同项目','WORKSPACE_MISMATCH');
          requireValue(work.status==='accepted','来源工作须已验收','INVALID_STATE');
          requireValue(input.sourceVersions?.[id]===work.version,'来源工作版本已变化','CONFLICT');
        }
      }
      return this.#put('workflow',{id:randomUUID(),workspaceId:input.workspaceId,...definition,status:'available',version:1,
        ...(input.sourceWorkIds?{sourceWorkIds:input.sourceWorkIds,sourceVersions:input.sourceVersions}:{}),createdAt:timestamp,updatedAt:timestamp});
    }
    if(input.type==='workflow.update') {
      const workflow=this.#required('workflow',input.workflowId);this.#version(workflow,input,true);
      requireValue(workflow.status==='available','历史来源只读','INVALID_STATE');
      Object.assign(workflow,definitionSchema(input.definition));workflow.version++;workflow.updatedAt=timestamp;
      return this.#put('workflow',workflow);
    }
    if(input.type==='workflow.authorize') fail('MIGRATION_REQUIRED','请使用work.authorize或use.authorize确认具体工作授权');
    if(['workflow.start','use.create'].includes(input.type)) {
      const workflow=input.type==='workflow.start'?this.#required('workflow',input.workflowId):null;
      if(workflow) {this.#version(workflow,input,true);requireValue(workflow.status==='available','历史来源不可直接使用','INVALID_STATE');}
      const workspaceId=workflow?workflow.workspaceId:input.workspaceId;this.#workspace(workspaceId);
      const definition=definitionSchema(workflow?{title:workflow.title,description:workflow.description,knowledge:workflow.knowledge,parameters:workflow.parameters,stages:workflow.stages}:input.definition,input.stageInputs);
      if(dispatchEvidence) this.#checkDispatchDefinition(dispatchEvidence,definition,workflow===null);
      const use={id:randomUUID(),workspaceId,workflowId:workflow?.id??null,workflowVersion:workflow?.version??null,
        version:1,status:'proposed',definitionSnapshot:definition,parameters:parameterValues(definition,input.parameters),
        execution:this.#execution(input),confirmation:null,workIds:[],stageWorkIds:{},createdAt:timestamp,updatedAt:timestamp,
        ...(dispatchEvidence ? {dispatchEvidence}: {})};
      const launch=this.#autoStart(input,actor,busLaunch,use.execution,definition.stages.flatMap(stage=>stage.checks));
      if(launch) {
        use.execution.permissionPreset=busLaunch.permissionPreset;
        return this.#materializeUse(use,launch,timestamp);
      }
      this.#put('use',use);return {use:this.#useProgress(use),works:[]};
    }
    if(['use.cancel','use.delete'].includes(input.type)) {
      const use=this.#required('use',input.useId);this.#version(use,input,true);
      if(input.type==='use.delete') {
        this.#allowDeletion('use',use);
        this.#db.prepare('DELETE FROM uses WHERE id=?').run(use.id);return use;
      }
      requireValue(use.status==='proposed','仅待确认提案可取消','INVALID_STATE');
      use.status='cancelled';use.version++;use.updatedAt=timestamp;this.#put('use',use);
      return this.#useProgress(use);
    }
    if(input.type==='use.update') {
      const use=this.#required('use',input.useId);this.#version(use,input,true);
      requireValue(use.status==='proposed','仅待确认提案可修改','INVALID_STATE');
      if(input.definition!==undefined || input.stageInputs!==undefined) {
        use.definitionSnapshot=definitionSchema(input.definition===undefined?use.definitionSnapshot:input.definition,input.stageInputs);
        if(use.dispatchEvidence) this.#checkDispatchDefinition(use.dispatchEvidence,use.definitionSnapshot,input.definition!==undefined || use.workflowId===null);
        if(input.definition!==undefined && use.workflowId!==null) {use.sourceWorkflowId=use.workflowId;use.sourceWorkflowVersion=use.workflowVersion;use.workflowId=null;use.workflowVersion=null;}
      }
      use.parameters=parameterValues(use.definitionSnapshot,input.parameters??use.parameters);
      use.execution=this.#execution({...use.execution,...Object.fromEntries(['model','permissionPreset','autoAccept'].filter(k=>input[k]!==undefined).map(k=>[k,input[k]]))});
      use.version++;use.updatedAt=timestamp;this.#put('use',use);return this.#useProgress(use);
    }
    if(input.type==='use.confirm') {
      requireValue(actor.kind==='user','使用须由用户确认','FORBIDDEN');
      const use=this.#required('use',input.useId);
      if(use.status==='confirmed') {
        requireValue(!use.legacy,'历史使用保持既有工作','INVALID_STATE');
        requireValue(input.expectedVersion===use.confirmation.proposalVersion,'提案版本已变化','CONFLICT');
        return {use:this.#useProgress(use),works:use.workIds.map(id=>this.#required('work',id))};
      }
      this.#version(use,input,true);
      requireValue(use.status==='proposed','仅待确认提案可确认','INVALID_STATE');this.#workspace(use.workspaceId);
      requireValue(use.execution.model,'须选择本次模型','INVALID_INPUT');
      if(use.dispatchEvidence) this.#checkDispatchDefinition(use.dispatchEvidence,use.definitionSnapshot,use.workflowId===null);
      return this.#materializeUse(use,actor,timestamp);
    }
    if(['work.confirm','work.authorize','use.authorize'].includes(input.type)) {
      requireValue(actor.kind==='user','工作授权须由用户确认','FORBIDDEN');
      const isUse=input.type==='use.authorize',target=this.#required(isUse?'use':'work',isUse?input.useId:input.workId);this.#version(target,input,true);
      const autoAccept=input.type==='work.confirm'?(input.autoAccept??false):input.autoAccept;
      requireValue(typeof autoAccept==='boolean','自动验收授权须为布尔值');
      if(isUse) requireValue(target.status==='confirmed','须先确认本次使用','INVALID_STATE');
      const works=isUse?target.workIds.map(id=>this.#required('work',id)):[target];
      for(const work of works) {
        if(input.type==='work.confirm') {
          requireValue(['awaiting_model','queued','paused'].includes(work.status),'当前工作状态不支持确认','INVALID_STATE');
          this.#confirmWork(work,actor,autoAccept);
        } else work.authorization={autoAccept,actor,at:timestamp,workVersion:work.version};
        this.#saveWork(work);
      }
      if(isUse) {target.execution.autoAccept=autoAccept;target.version++;target.updatedAt=timestamp;this.#put('use',target);return this.#useProgress(target);}
      return target;
    }
    if(input.type==='work.delete') {
      const work=this.#required('work',input.workId);this.#version(work,input,true);
      this.#allowDeletion('work',work);
      if(work.useId!==null) {
        const use=this.#required('use',work.useId);
        use.workIds=use.workIds.filter(id=>id!==work.id);
        use.stageWorkIds=Object.fromEntries(Object.entries(use.stageWorkIds).filter(([,id])=>id!==work.id));
        use.version++;use.updatedAt=timestamp;this.#put('use',use);
      }
      for(const table of ['work_documents','controls','runs']) this.#db.prepare(`DELETE FROM ${table} WHERE workId=?`).run(work.id);
      this.#db.prepare('DELETE FROM works WHERE id=?').run(work.id);return work;
    }
    if(input.type==='work.create') {
      this.#workspace(input.workspaceId);
      text(input.title,'任务标题');
      requireValue(input.description===undefined || typeof input.description==='string','任务描述须为文字');
      requireValue(input.scope===undefined || typeof input.scope==='string','任务范围须为文字');
      requireValue(input.manualGate===undefined || typeof input.manualGate==='boolean','人工关卡须为布尔值');
      if(input.model!=null) modelSchema(input.model);
      if(input.workflowId!=null) {
        const workflow=this.#required('workflow',input.workflowId);
        requireValue(workflow.workspaceId===input.workspaceId,'任务和流程须属于同一工作区','WORKSPACE_MISMATCH');
      }
      const dependencies=input.dependsOn??[];
      if(input.sessionId!=null) text(input.sessionId,'会话ID');
      requireValue(Array.isArray(dependencies) && new Set(dependencies).size===dependencies.length,'依赖须为唯一任务ID数组');
      for(const id of dependencies) {
        const dependency=this.#required('work',id);
        requireValue(dependency.workspaceId===input.workspaceId,'依赖任务须属于同一工作区','WORKSPACE_MISMATCH');
      }
      const work=this.#newWork(input);
      if(dispatchEvidence) {
        this.#checkDispatchDefinition(dispatchEvidence,{stages:[{id:null,instructions:work.description,outputs:work.outputs}]},true);
        work.dispatchEvidence=dispatchEvidence;
      }
      for(const ref of Object.values(work.inputs)) if(ref.kind==='result') {
        const upstream=this.#required('work',ref.workId);
        requireValue(upstream.workspaceId===work.workspaceId,'输入来源须同项目','WORKSPACE_MISMATCH');
        requireValue(upstream.outputs.some(o=>o.name===ref.output),'输入来源输出未声明','INVALID_DEPENDENCY');
        if(!work.dependsOn.includes(ref.workId)) work.dependsOn.push(ref.workId);
      }
      if(work.workflowId) {const workflow=this.#required('workflow',work.workflowId);work.definitionSnapshot={description:workflow.description,knowledge:workflow.knowledge};}
      const launch=this.#autoStart(input,actor,busLaunch,{model:work.model,permissionPreset:work.permissionPreset,autoAccept:false},work.checks);
      if(launch) {
        work.permissionPreset=busLaunch.permissionPreset;
        this.#confirmWork(work,launch,false);
      }
      return this.#put('work',work);
    }
    if(['work.setModel','work.approveModel'].includes(input.type)) {
      if(input.type==='work.approveModel') requireValue(actor.kind==='user','模型同意须由用户确认','FORBIDDEN');
      const work=this.#required('work',input.workId);
      this.#version(work,input,input.type==='work.approveModel');
      requireValue(['awaiting_model','queued','paused','failed','review'].includes(work.status),'当前任务状态不支持修改模型','INVALID_STATE');
      if(input.type==='work.approveModel') requireValue(['awaiting_model','queued','paused'].includes(work.status),'任务已有结果，须先发起返工或变更模型','INVALID_STATE');
      if(input.type==='work.setModel') {
        work.model=modelSchema(input.model); work.modelRevision++; work.modelConsent=null;
        if(work.status!=='paused') work.status='awaiting_model';
        work.result=null;
      } else {
        requireValue(work.model && input.modelRevision===work.modelRevision,'模型版本已变化','CONFLICT');
        work.modelConsent={modelRevision:work.modelRevision,model:work.model,actor,at:timestamp};
        if(work.status!=='paused') work.status='queued';
      }
      return this.#saveWork(work);
    }
    if(['work.setChecks','work.approveChecks'].includes(input.type)) {
      if(input.type==='work.approveChecks') requireValue(actor.kind==='user','命令检查须由用户授权','FORBIDDEN');
      const work=this.#required('work',input.workId);
      this.#version(work,input,input.type==='work.approveChecks');
      requireValue(['awaiting_model','queued','paused','failed','review'].includes(work.status),'当前任务状态不支持修改检查','INVALID_STATE');
      if(input.type==='work.setChecks') {
        requireValue(work.resultRecovery===undefined,'补交结果期间沿用原检查','INVALID_STATE');
        work.checks=checksSchema(input.checks); work.checksRevision++; work.checksConsent=null;work.authorization=null;
        work.result=null;
        if(work.status==='review') work.status=work.modelConsent?'queued':'awaiting_model';
      } else {
        requireValue(input.checksRevision===work.checksRevision,'检查版本已变化','CONFLICT');
        work.checksConsent={checksRevision:work.checksRevision,checks:work.checks,
          checksHash:createHash('sha256').update(JSON.stringify(work.checks)).digest('hex'),actor,at:timestamp};
      }
      return this.#saveWork(work);
    }
    if(input.type==='work.completeResult') {
      const work=this.#required('work',input.workId);this.#version(work,input,true);
      requireValue(canCompleteResult(work),'当前工作不能仅补交已有结果','INVALID_STATE');
      const information=input.information??'';
      requireValue(typeof information==='string','结果位置或说明须为文字');bounded(information);
      work.resultRecovery={runId:work.result.runId,information};
      work.result=null;work.wait=null;
      work.status=work.modelConsent?'queued':'awaiting_model';
      return this.#saveWork(work);
    }
    if(input.type==='work.rework') {
      const work=this.#required('work',input.workId); this.#version(work,input);
      requireValue(['review','accepted','failed','cancelled','paused'].includes(work.status),'当前任务状态不支持返工','INVALID_STATE');
      requireValue(!work.wait?.missingInformation || resultIncomplete(work),'请先补充原操作所需信息','INVALID_STATE');
      const preview=this.#reworkPreview(work.id),feedback=text(input.feedback,'返工反馈');
      const selected=input.rerunWorkIds??[];
      requireValue(Array.isArray(selected) && new Set(selected).size===selected.length && selected.every(id=>preview.affected.some(a=>a.workId===id)),'返工范围须来自当前影响预览');
      if(preview.affected.length) {
        requireValue(actor.kind==='user','已消费结果的返工须由用户确认','FORBIDDEN');
        requireValue(input.impactToken===preview.impactToken,'返工影响已变化，请刷新预览','CONFLICT');
        for(const affected of preview.affected) {
          requireValue(!this.#db.prepare(`SELECT id FROM runs WHERE workId=? AND status IN ${activeRunSQL}`).get(affected.workId),'须先停止活动消费者','ACTIVE_CONSUMER');
          const consumer=this.#required('work',affected.workId);
          if(selected.includes(consumer.id)) {
            consumer.feedback=feedback;consumer.result=null;consumer.inputChanges=[];consumer.wait=null;
            delete consumer.resultRecovery;
            consumer.status=consumer.modelConsent?'queued':'awaiting_model';
          } else consumer.inputChanges.push({workId:work.id,resultVersion:work.result?.version??null,at:timestamp,consumedResults:affected.consumedResults});
          this.#saveWork(consumer);this.#event('work.reworkImpact',consumer,actor,{sourceWorkId:work.id,rerun:selected.includes(consumer.id)});
        }
      }
      work.feedback=feedback;work.result=null;work.inputChanges=[];work.wait=null;
      delete work.resultRecovery;
      work.status=work.modelConsent?'queued':'awaiting_model';
      return this.#saveWork(work);
    }
    if(input.type==='work.resume') {
      const work=this.#required('work',input.workId); this.#version(work,input);
      requireValue(work.status==='paused','只有已暂停任务可继续','INVALID_STATE');
      if(work.wait?.missingInformation) {
        requireValue(actor.kind==='user','补充外部信息须由用户提交','FORBIDDEN');
        this.#version(work,input,true);
        const information=text(input.information,'补充信息');
        bounded(information);
        const {missingInformation,coordination,...reference}=work.wait;
        work.wait={...reference,information};
      } else requireValue(input.information===undefined,'当前工作没有待补信息');
      if(work.wait?.investigation?.status==='pending') {
        work.status='waiting';
        return this.#saveRevokingCoordination(work,actor,timestamp,'work-paused');
      }
      if(work.wait?.nextCheckAt && work.wait.information===undefined) {
        const {coordination,...reference}=work.wait;
        work.wait=reference;
        work.status='waiting';
      } else work.status=work.modelConsent?'queued':'awaiting_model';
      return this.#saveWork(work);
    }
    if(input.type==='work.steer') {
      const work=this.#required('work',input.workId); this.#version(work,input,true);
      const message=text(input.text,'干预内容');
      requireValue(['dispatching','running'].includes(work.status),'当前任务状态不支持干预','INVALID_STATE');
      const row=this.#db.prepare("SELECT body FROM runs WHERE workId=? AND status IN ('dispatching','accepted','running')").get(work.id);
      requireValue(row,'干预须有活动运行','INVALID_STATE');
      const run=JSON.parse(row.body);
      this.#put('control',{id:randomUUID(),workId:work.id,workspaceId:work.workspaceId,workflowId:work.workflowId,
        runId:run.id,sessionId:run.sessionId,requestId:randomUUID(),kind:'steer',text:message,
        status:'pending',attempts:0,actor,createdAt:timestamp});
      return this.#saveWork(work);
    }
    if(['work.pause','work.cancel'].includes(input.type)) {
      const work=this.#required('work',input.workId); this.#version(work,input);
      const kind=input.type==='work.pause'?'pause':'cancel';
      const target=kind==='pause'?'paused':'cancelled', requested=`${kind}_requested`;
      if([target,requested].includes(work.status)) return work;
      requireValue(work.status!=='accepted' && work.status!=='cancelled' && !(kind==='pause'&&work.status==='cancel_requested'),'当前任务状态不支持此控制','INVALID_STATE');
      const revokeCoordination=work.status==='waiting';
      const row=this.#db.prepare(`SELECT body FROM runs WHERE workId=? AND status IN ${activeRunSQL}`).get(work.id);
      if(row) {
        const run=JSON.parse(row.body);
        work.status=requested; run.status=requested; this.#put('run',run);
        for(const row of this.#db.prepare("SELECT body FROM controls WHERE workId=? AND status='pending'").all(work.id)) {
          const previous=JSON.parse(row.body); previous.status='superseded'; previous.updatedAt=timestamp;
          this.#put('control',previous);
        }
        const control={id:randomUUID(),workId:work.id,workspaceId:work.workspaceId,workflowId:work.workflowId,
          runId:run.id,sessionId:run.sessionId,requestId:randomUUID(),kind,status:'pending',attempts:0,actor,createdAt:timestamp};
        this.#put('control',control);
      } else work.status=target;
      return revokeCoordination?this.#saveRevokingCoordination(work,actor,timestamp,kind==='pause'?'work-paused':'work-cancelled'):this.#saveWork(work);
    }
    if(input.type==='work.releaseGate') {
      requireValue(actor.kind==='user','人工关卡须由用户释放','FORBIDDEN');
      const work=this.#required('work',input.workId); this.#version(work,input,true);
      requireValue(work.gate && work.gate.required,'任务没有人工关卡','INVALID_STATE');
      work.gate.released=true; work.gate.release={actor,at:timestamp,workVersion:work.version};
      return this.#saveWork(work);
    }
    if(input.type==='work.accept') {
      requireValue(actor.kind==='user','验收须由用户确认','FORBIDDEN');
      const work=this.#required('work',input.workId); this.#version(work,input,true);
      requireValue(!resultIncomplete(work),'须先补齐必需结果','MISSING_OUTPUT');
      requireValue(work.status==='review','任务须有待验收结果','INVALID_STATE');
      requireValue(input.runId===work.result.runId,'须验收当前运行结果','CONFLICT');
      const run=this.#required('run',input.runId);
      requireValue(run.status==='completed','运行须正常完成','INVALID_STATE');
      requireValue(this.#outputsComplete(work,run.outputs),'须补全必需输出','MISSING_OUTPUT');
      requireValue(this.#resultEvidenceComplete(work,run),'须补全可核对的结果证据','MISSING_EVIDENCE');
      if(work.outputs.some(output=>output.evidence && (output.required || Object.hasOwn(run.outputs,output.name)))) {
        requireValue(run.verificationPassed,'须通过本次结果证据复核后验收','RESULT_EVIDENCE_UNVERIFIED');
        requireValue(acceptanceEvidence?.runId===run.id && acceptanceEvidence.resultVersion===run.resultVersion &&
          sameResultEvidence(run.resultEvidence,acceptanceEvidence.receipts) &&
          sameResultEvidence(run.resultEvidence.filter(item=>item.kind==='file'),acceptanceEvidence.readFiles()),
          '本次结果证据已变化或不可用，请恢复原版本或发起返工','RESULT_EVIDENCE_CHANGED');
      }
      work.status='accepted';
      work.result.acceptance={actor,at:timestamp,runId:run.id,workVersion:work.version,resultVersion:work.result.version};
      return this.#saveWork(work);
    }
    fail('UNKNOWN_COMMAND',`未知命令：${input.type}`);
  }
}
