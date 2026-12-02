import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {constants,closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {join,relative} from 'node:path';
import {contextError, jsonBytes, prefixDigest, redact} from '../context/budget.mjs';
import {requireValue} from '../core/schema.mjs';
import {locate, projectPath, readSource} from './manual-workflow.mjs';

const maxSourceBytes=48*1024;
const maxReceipts=32;
const mark=/^[A-Za-z][A-Za-z0-9_-]{0,47}$/u;
const defaults=[{id:'instructions',file:'AGENTS.md',title:'项目指令'},{id:'overview',file:'README.md',title:'项目入口'}];
const rules={id:'projectRules',title:'项目现行规则',kind:'workspace',required:false,locator:'项目共享知识'};
const configError='DISPATCH_SOURCE_CONFIG';
const supportedFile=/\.(?:md|markdown|txt|json|csv|ya?ml)$/iu;
const sourceKeys=new Set(['id','title','required','file','url','bearerEnv','result']);
const inputError='DISPATCH_SOURCE_INVALID';

function sourceConfig(value) {
  requireValue(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(k=>sourceKeys.has(k)) &&
    typeof value.id==='string' && mark.test(value.id) && (value.title===undefined || typeof value.title==='string' && value.title.length<=120) &&
    (value.required===undefined || typeof value.required==='boolean') && (value.result===undefined || typeof value.result==='boolean') && (Object.hasOwn(value,'file')!==Object.hasOwn(value,'url')),
    '项目派发来源须有唯一来源名和一种读取方式',configError);
  const common={id:value.id,title:value.title??value.id,required:value.required??false,result:value.result??false};
  if(value.file!==undefined) {
    const file=projectPath(value.file,configError);
    requireValue(supportedFile.test(file) && file.split('/').every(part=>!/^\.(?!agents$|dsh$)/iu.test(part)) && value.bearerEnv===undefined,
      '项目派发文件须为项目内的文本资料',configError);
    return {...common,kind:'file',locator:file};
  }
  requireValue(typeof value.url==='string' && value.url.length<=1000 && URL.canParse(value.url),'派发来源需要有效 HTTPS 地址',configError);
  const url=new URL(value.url);
  requireValue(url.protocol==='https:' && !url.username && !url.password && !url.hash &&
    (value.bearerEnv===undefined || /^[A-Z_][A-Z0-9_]{0,79}$/u.test(value.bearerEnv)),
    '派发来源需要固定 HTTPS 地址及可选的凭据环境变量',configError);
  return {...common,kind:'https',locator:url.origin+url.pathname,url:url.href,bearerEnv:value.bearerEnv};
}

async function local(source,workspace) {
  try {
    const file=await locate(await realpath(workspace.path),source.locator);
    return file===null ? {status:'not_found'} : {status:'found',text:await readSource(file,source.locator,maxSourceBytes)};
  } catch(error) {
    if(['EACCES','EPERM','ELOOP','MANUAL_PATH'].includes(error.code)) return {status:'forbidden'};
    if(error.code==='ENOENT') return {status:'not_found'};
    if(['MANUAL_SIZE','MANUAL_INPUT'].includes(error.code)) return {status:'unavailable',reason:error.code==='MANUAL_SIZE'?'source_too_large':'not_text'};
    throw error;
  }
}

async function remote(source,signal) {
  const bearer=source.bearerEnv===undefined ? undefined : process.env[source.bearerEnv];
  if(source.bearerEnv!==undefined && !bearer) return {status:'forbidden'};
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
  try {
    const response=await fetch(source.url,{method:'GET',redirect:'error',signal:deadline,
      headers:{Accept:'application/json,text/plain,text/markdown',...(bearer===undefined?{}:{Authorization:`Bearer ${bearer}`})}});
    try {
      if(response.status===401 || response.status===403) return {status:'forbidden'};
      if(response.status===404 || response.status===410) return {status:'not_found'};
      if(!response.ok || response.body===null) return {status:'unavailable',reason:`http_${response.status}`};
      const type=(response.headers.get('content-type')??'').split(';')[0].trim();
      if(!['application/json','text/plain','text/markdown'].includes(type)) return {status:'unavailable',reason:'not_text'};
      const stream=response.body.getReader();
      try {
        let size=0; const chunks=[];
        for(;;) {
          const {done,value}=await stream.read();
          if(done) break;
          size+=value.byteLength;
          if(size>maxSourceBytes) return {status:'unavailable',reason:'source_too_large'};
          chunks.push(value);
        }
        const body=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size));
        const text=type==='application/json'?JSON.stringify(redact(JSON.parse(body),bearer?[bearer]:[]),null,2):redact(body,bearer?[bearer]:[]);
        return text.trim()?{status:'found',text}:{status:'not_found'};
      } finally {stream.releaseLock();}
    } finally {if(response.body!==null) await response.body.cancel();}
  } catch(error) {
    signal.throwIfAborted();
    if(error instanceof SyntaxError || error instanceof TypeError || deadline.aborted) return {status:'unavailable',reason:'read_failed'};
    throw error;
  }
}

export function createProjectEvidence(configuration={},getWorkspace) {
  requireValue(configuration && typeof configuration==='object' && !Array.isArray(configuration),'dispatchSources 须按原生工作区 ID 配置',configError);
  const map=new Map(Object.entries(configuration).map(([id,items])=>{
    requireValue(Array.isArray(items) && items.length<=8,'每项目最多配置 8 个派发来源',configError);
    const list=items.map(sourceConfig);
    requireValue(list.every(source=>source.id!==rules.id),'此来源名由项目规则保留',configError);
    requireValue(new Set(list.map(item=>item.id)).size===list.length,'项目派发来源名须唯一',configError);
    return [id,list];
  }));
  const get=id=>{
    requireValue(typeof id==='string' && id.length>0,'请指定当前项目',inputError);
    const workspace=getWorkspace(id);
    requireValue(workspace && workspace.id===id,'项目不可读取','NOT_FOUND');
    return workspace;
  };
  const configured=id=>map.get(id)??[];
  const sources=id=>[...configured(id),rules,...defaults.filter(source=>!configured(id).some(item=>item.id===source.id)).map(sourceConfig)];
  return {
    catalog(workspaceId) {
      const workspace=get(workspaceId);
      return {workspaceId,title:workspace.title??workspaceId,sources:sources(workspaceId).map(({id,title,kind,required,locator,result})=>({id,title,kind,required,locator,...(result?{result}: {})}))};
    },
    required:workspaceId=>configured(workspaceId).filter(s=>s.required).map(s=>s.id),
    permitsResult:(workspaceId,id)=>configured(workspaceId).some(source=>source.id===id && source.result),
    async read(workspaceId,id,signal) {
      const workspace=get(workspaceId);
      signal.throwIfAborted();
      const source=sources(workspaceId).find(source=>source.id===id);
      if(source===undefined) return {status:'forbidden',workspaceId,id};
      const value=source.kind==='workspace'
        ? (workspace.knowledge?.trim()?{status:'found',text:workspace.knowledge}:{status:'not_found'})
        : await (source.kind==='file'?local(source,workspace):remote(source,signal));
      signal.throwIfAborted();
      requireValue(get(workspaceId).path===workspace.path,'项目目录已变更，请重新读取','CONFLICT');
      const metadata={workspaceId,id,kind:source.kind,title:source.title,locator:source.locator,observedAt:new Date().toISOString()};
      if(value.status!=='found') return {...metadata,...value};
      const text=redact(value.text);
      if(Buffer.byteLength(text)>maxSourceBytes) return {...metadata,status:'unavailable',reason:'source_too_large'};
      return {...metadata,status:'found',revision:prefixDigest(text),text};
    },
  };
}

/** A receipt cites bytes visible in this conversation turn, under one project. */
export function createDispatchEvidence(projectEvidence,request,signal=new AbortController().signal) {
  const results=new Map();
  let state;
  function sync() {
    const current=request();
    requireValue(current!==null,'请在当前用户请求中读取项目依据','DISPATCH_REQUEST_REQUIRED');
    if(current.messageId!==state?.messageId || current.sessionId!==state.sessionId) {results.clear();state=current;}
    return state;
  }
  function scope(workspaceId) {
    const current=sync();
    requireValue(current.workspaceId===undefined || current.workspaceId===workspaceId,'须沿用原请求已确认的项目','WORKSPACE_MISMATCH');
    return current;
  }
  return {
    catalog(workspaceId) {scope(workspaceId);return projectEvidence.catalog(workspaceId);},
    required(workspaceId) {return projectEvidence.required(workspaceId).length>0;},
    assertCurrent(expected) {requireValue(sync()===expected,'请求已变化，请重新核对项目依据','CONFLICT');},
    async read(workspaceId,id,offset=0,limit=10000) {
      const before=scope(workspaceId);
      requireValue(Number.isSafeInteger(offset) && offset>=0,'来源偏移须为非负整数',inputError);
      requireValue(results.size<maxReceipts,'本轮查证已达来源读取上限','DISPATCH_SOURCE_LIMIT');
      const result=await projectEvidence.read(workspaceId,id,signal);
      requireValue(sync()===before,'请在当前请求重新读取项目依据','CONFLICT');
      for(const [key,value] of results) if(value.workspaceId===workspaceId && value.id===id && value.revision!==result.revision) results.delete(key);
      if(result.status!=='found') return result;
      const {text,...meta}=result,points=Array.from(text);
      requireValue(offset<points.length,'来源偏移超出范围',inputError);
      const ref=randomUUID(),stop=Math.min(points.length,offset+2800);
      const take=end=>({...meta,ref,text:points.slice(offset,end).join(''),nextOffset:end<points.length?end:null});
      let end=stop, page=take(end);
      while(jsonBytes(page)>limit && end>offset) {end=offset+Math.floor((end-offset)/2);page=take(end);}
      requireValue(end>offset,'查询预算不足以返回项目来源','LOOM_QUERY_BUDGET');
      requireValue(results.size<maxReceipts,'本轮查证已达来源读取上限','DISPATCH_SOURCE_LIMIT');
      results.set(ref,page);
      return page;
    },
    adopt(workspaceId,refs,expected) {
      const current=scope(workspaceId),required=projectEvidence.required(workspaceId);
      if(expected!==undefined) requireValue(current===expected,'请求已变化，请重新核对项目依据','CONFLICT');
      requireValue(Array.isArray(refs) && refs.length<=8 && new Set(refs.map(source=>JSON.stringify([source?.ref,source?.stageId,source?.quote]))).size===refs.length,
        '请提交最多八条不同的查证引用',inputError);
      const sources=refs.map(source=>{
        requireValue(source && typeof source.ref==='string' && typeof source.quote==='string' && source.quote.trim().length>=3 && source.quote.length<=320,
          '查证引用须包含原文短句',inputError);
        const result=results.get(source.ref);
        requireValue(result && result.workspaceId===workspaceId && result.text.includes(source.quote),'引用须来自本轮实际读取的本项目原文',inputError);
        const {id,kind,title,locator,revision,observedAt}=result;
        requireValue(source.stageId===undefined || typeof source.stageId==='string' && source.stageId.length<=128,'步骤引用须为有效 ID',inputError);
        return {id,kind,title,locator,revision,observedAt,quote:source.quote,...(source.stageId===undefined?{}:{stageId:source.stageId})};
      });
      requireValue(required.every(id=>sources.some(s=>s.id===id)),'请先查证并引用此项目的必要来源','DISPATCH_EVIDENCE_REQUIRED');
      return {workspaceId,request:current,sources,requiredSourceIds:required};
    },
  };
}


export function readRunFile(workspace,path,run) {
  try {path=projectPath(path);}
  catch(error) {if(error.code==='MANUAL_PATH') return {status:'forbidden'};throw error;}
  if(!supportedFile.test(path) || path.split('/').some(part=>part.startsWith('.'))) return {status:'forbidden'};
  const receipt=status=>({status,locator:path});
  let handle;
  try {
    const parts=path.split('/');
    let file=realpathSync(workspace.path),entry;
    for(const [index,part] of parts.entries()) {
      file=join(file,part);entry=lstatSync(file);
      if(!(index===parts.length-1?entry.isFile():entry.isDirectory())) return receipt('forbidden');
    }
    handle=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info=fstatSync(handle);
    if(!info.isFile() || info.dev!==entry.dev || info.ino!==entry.ino || relative(file,realpathSync(file))!=='') return receipt('forbidden');
    if(info.size>maxSourceBytes) return {...receipt('unavailable'),reason:'source_too_large'};
    const buffer=Buffer.alloc(maxSourceBytes+1);let size=0;
    while(size<buffer.length) {
      const count=readSync(handle,buffer,size,buffer.length-size,size);
      if(count===0) break;
      size+=count;
    }
    if(size>maxSourceBytes) return {...receipt('unavailable'),reason:'source_too_large'};
    const bytes=buffer.subarray(0,size),body=bytes.toString('utf8');
    if(!body.trim() || body.includes('\u0000') || !Buffer.from(body).equals(bytes)) return {...receipt('unavailable'),reason:'not_text'};
    const current=lstatSync(file);
    if(!current.isFile() || current.ino!==info.ino || current.dev!==info.dev || current.size!==info.size ||
       current.mtimeMs!==info.mtimeMs || relative(file,realpathSync(file))!=='') return receipt('stale');
    if(!body.includes(run.requestId)) return receipt('stale');
    const text=redact(body);
    return {...receipt('found'),revision:prefixDigest(body),excerpt:text.slice(0,2000),truncated:text.length>2000};
  } catch(error) {
    if(['EACCES','EPERM','ELOOP'].includes(error.code)) return receipt('forbidden');
    if(['ENOENT','ENOTDIR'].includes(error.code)) return receipt('not_found');
    throw error;
  } finally {if(handle!==undefined) closeSync(handle);}
}

export async function readResultEvidence(workspace,outputs,values,projectEvidence,signal,run) {
  const declarations=outputs.filter(output=>output.evidence!==undefined && (output.required || Object.hasOwn(values,output.name)));
  const observed=await Promise.all(declarations.map(async({name,evidence:kind})=>{
    const value=values[name],base={name,kind};
    signal.throwIfAborted();
    if(!Object.hasOwn(values,name)) return {...base,status:'missing_output'};
    if(kind==='file') return base;
    if(!value || typeof value.sourceId!=='string' || typeof value.quote!=='string' || value.quote.trim().length<3 || value.quote.length>320) return {...base,status:'invalid_output'};
    if(!projectEvidence.permitsResult(workspace.id,value.sourceId)) return {...base,status:'forbidden'};
    if(!value.quote.includes(run.requestId)) return {...base,status:'stale'};
    const {status,text,locator,revision,observedAt,reason}=await projectEvidence.read(workspace.id,value.sourceId,signal);
    if(status!=='found') return {...base,status,locator,reason};
    if(!text.includes(value.quote)) return {...base,status:'not_found',locator};
    return {...base,status,locator,revision,observedAt,excerpt:value.quote};
  }));
  signal.throwIfAborted();
  return observed.map(r=>r.kind==='file' && r.status===undefined ? {...r,...readRunFile(workspace,values[r.name],run)} : r);
}
