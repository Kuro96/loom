import { useState } from 'react';
import { Badge, ErrorNotice, Field, InlinePage, WorkspacePicker } from './components.jsx';
import { projectName } from './project-navigation.jsx';
import { SummaryText, workWaitReason } from './work-result.jsx';

const actions = {
  proposal: ['本批工作等待确认执行', '核对执行'],
  execution: ['执行方案等待确认', '查看执行方案'],
  gate: ['执行前需要人工放行', '查看放行条件'],
  native_approval: ['执行对话中有审批请求', '查看审批请求'],
  native_question: ['执行对话等待补充输入', '查看待补输入'],
  native_other: ['执行对话中有待处理请求', '查看待处理请求'],
  result: ['执行已完成，结果待验收', '查看结果'],
  external_input: ['外部核对需要补充信息', '查看待补信息'],
  coordination_retry: ['后台查证需要重试', '查看卡点'],
};

export function WorkRow({ row, workspaceId, workflowFilter, workflows, workspaces, busy, onDetail, onDecision }) {
  const flow = row.workflowId === null ? '未分类' : workflows.find(f => f.id === row.workflowId)?.title ?? '历史工作流';
  const project = !workspaceId && projectName(workspaces, row.workspaceId);
  const decision = row.category === 'interaction' && (row.proposal ? 'proposal' : row.decision);
  const action = actions[decision];
  const missingOutput = decision === 'result' && row.work.outputs.some(output => output.required && !Object.hasOwn(row.work.result.outputs, output.name));
  const missingEvidence = decision === 'result' && row.work.result.evidence?.some(item => item.status !== 'found');
  const reason = decision === 'proposal' ? `${row.proposal.definitionSnapshot.stages.length} 项工作待确认` : missingOutput ? '执行已完成，缺少验收所需的结果' : missingEvidence ? '待补充结果证据' : decision === 'execution' && !row.work.model ? '等待选择执行模型'
    : decision === 'execution' && row.work.modelConsent?.modelRevision === row.work.modelRevision ? '命令检查等待授权'
    : decision === 'external_input' ? row.work.wait.missingInformation : action?.[0];
  const progress = row.status === 'waiting' && row.work.wait && workWaitReason(row.work.wait);
  const context = [project, ...(action ? [reason] : [!workflowFilter && flow, progress || new Date(row.createdAt).toLocaleString()])].filter(Boolean).join(' · ');
  return <button type="button" className="loom-work-row" data-use-id={row.proposal?.id} data-stage-id={row.stageId} data-work-id={row.work?.id}
    aria-label={action ? `${row.title}：${action[1]} · ${context}` : undefined} disabled={Boolean(action && busy)} onClick={action ? () => onDecision(decision) : onDetail}><div>
    <strong>{row.title}</strong><small title={context}>{context}</small>
  </div>{action ? <span className="loom-attention-action">{action[1]}</span> : <Badge status={row.status} />}</button>;
}

export function PendingRequests({ rows, workspaces, onOpen }) {
  if (!rows.length) return null;
  return <section aria-label="待澄清请求"><h3 className="loom-group-title">待澄清请求</h3>{rows.map(({ intent }) => <div className="loom-decision-row" key={intent.id}>
    <div className="loom-request-summary"><strong>{intent.text}</strong><small>{intent.workspaceId ? `${projectName(workspaces, intent.workspaceId)} · ${intent.dispatchIssue ? intent.dispatchIssue.message : intent.continuation?.acceptedAt ? '已交给总控' : '待交给总控'}` : '等待确定所属项目'}</small></div>
    <button type="button" onClick={() => onOpen(intent)}>查看请求</button>
  </div>)}</section>;
}

export function PendingRequestPage({ intent, projects, continueIntent, onClose, onConversation }) {
  const [workspaceId, setWorkspaceId] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(null);
  const selected = workspaceId || intent.workspaceId;
  const submitted = selected === intent.workspaceId && Boolean(intent.continuation?.acceptedAt) && !intent.dispatchIssue;
  const choices = projects.map(project => projects.some(other => other.workspaceId !== project.workspaceId && other.title === project.title)
    ? { ...project, title: `${project.title} · ${project.path}` } : project);
  async function submit(event) {
    event.preventDefault();
    if (!selected || submitted || busy) return;
    setBusy(true); setError(null);
    try {
      const receipt = await continueIntent({ intentId: intent.id, workspaceId: selected, expectedVersion: intent.version ?? 1 });
      await onConversation(receipt.sessionId, true);
    } catch (reason) { setError(reason); }
    finally { setBusy(false); }
  }
  return <InlinePage title={intent.dispatchIssue ? '派发前查证' : '核对请求归属'} onBack={onClose} busy={busy}>
    <h3>原请求</h3><SummaryText>{intent.text}</SummaryText>
    {intent.workspaceId && <p>所属项目：{projectName(choices, intent.workspaceId)}</p>}
    {intent.dispatchIssue ? <p className="loom-warning">{intent.dispatchIssue.message}</p> : <p className="loom-hint">{intent.continuation?.acceptedAt ? '已交给总控。请在协调对话查看回复或补充信息。' : '交给总控后，可在原对话查看核对结果和下一步。'}</p>}
    <form onSubmit={submit}>
      <ErrorNotice error={error} />
      <Field label={intent.workspaceId ? '更改项目' : '所属项目'}><WorkspacePicker workspaces={choices} value={workspaceId} onChange={setWorkspaceId} disabled={busy} /></Field>
      <footer>{!submitted && <button type="submit" className="loom-primary" disabled={!selected || busy}>{busy ? '正在交给总控…' : selected === intent.workspaceId ? (intent.dispatchIssue ? '重新查证' : '继续处理') : '确认项目并继续'}</button>}
        <button type="button" disabled={busy} onClick={() => onConversation(intent.continuation?.sessionId, false)}>{intent.continuation?.acceptedAt ? '查看协调对话' : '回协调对话'}</button></footer>
    </form>
  </InlinePage>;
}
