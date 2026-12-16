'use client';

import { useRef, useState } from 'react';
import type { AgencyBootstrap, BackendTaxTask, BackendTicket } from '@/lib/agency-api';
import { assignAgencyTicket, sendAgencyMaterialReminder, transitionAgencyTicket, updateAgencyTaxTask } from '@/lib/agency-api';
import { canAssignBackendTicket, canProcessBackendTicket, isBackendAgencyStaff } from '@/policies';
import { WorkspaceButton } from '@/components/workspace/workspace-shell-primitives';
import { materialReminderBatchCandidates, preparationBatchCandidates, runLowRiskBatch, type BatchResult } from './operator-batch';

type TicketBatchItem = { key: string; label: string; ticket: BackendTicket };
type PreparationBatchItem = { key: string; label: string; task: BackendTaxTask };
type OperatorBatchItem = TicketBatchItem | PreparationBatchItem;

export function OperatorBatchPanel({ bootstrap, visibleTicketIds, visibleTaxTaskIds, onComplete }: {
  bootstrap: AgencyBootstrap;
  visibleTicketIds: string[];
  visibleTaxTaskIds: string[];
  onComplete: () => Promise<void>;
}) {
  const [action, setAction] = useState<'start' | 'assign' | 'prepare' | 'remind'>('start');
  const [assigneeId, setAssigneeId] = useState(bootstrap.currentUser.id);
  const [selected, setSelected] = useState<OperatorBatchItem[]>([]);
  const [results, setResults] = useState<BatchResult[]>([]);
  const [busy, setBusy] = useState(false);
  const operationId = useRef('');
  const canAssign = canAssignBackendTicket(bootstrap.currentUser);
  const organizationId = bootstrap.currentUser.organizationId || bootstrap.currentUser.tenantId;
  const team = bootstrap.users.filter((user) => isBackendAgencyStaff(user)
    && (user.organizationId || user.tenantId) === organizationId && user.status !== 'disabled');
  const assignee = team.find((user) => user.id === assigneeId);
  const availableTickets = bootstrap.tickets.filter((ticket) => visibleTicketIds.includes(ticket.id)
    && ticket.status === 'open' && !['high', 'urgent'].includes(ticket.priority || ''));
  const availablePreparationTasks = preparationBatchCandidates(bootstrap.taxTasks, visibleTaxTaskIds);
  const availableReminderTasks = materialReminderBatchCandidates(bootstrap.taxTasks, visibleTaxTaskIds);
  const effectiveAction = action === 'start' && !availableTickets.length
    ? availablePreparationTasks.length ? 'prepare' : 'remind'
    : action;
  const taskCandidates = effectiveAction === 'prepare' ? availablePreparationTasks : availableReminderTasks;
  const candidates: OperatorBatchItem[] = ['prepare', 'remind'].includes(effectiveAction)
    ? taskCandidates.map((task) => ({
        key: task.id,
        task,
        label: `${bootstrap.enterprises.find((enterprise) => enterprise.id === task.enterpriseId)?.name || '客户'} · ${task.title || '财税准备'}`
      }))
    : availableTickets.filter((ticket) => (effectiveAction === 'assign'
        ? canAssign && ticket.assignedTo !== assigneeId
        : canProcessBackendTicket(bootstrap.currentUser, ticket) || (!ticket.assignedTo && canAssign)))
      .map((ticket) => ({ key: ticket.id, ticket, label: `${bootstrap.enterprises.find((enterprise) => enterprise.id === ticket.enterpriseId)?.name || '客户'} · ${ticket.typeLabel || '客户咨询'}` }));

  async function execute() {
    if (effectiveAction === 'assign' && (!canAssign || !assignee)) return;
    setBusy(true);
    try {
      if (!operationId.current) operationId.current = crypto.randomUUID();
      const next = await runLowRiskBatch(selected, (item) => 'task' in item
        ? effectiveAction === 'remind'
          ? sendAgencyMaterialReminder(item.task.id, `material-reminder:${operationId.current}:${item.task.id}`)
          : updateAgencyTaxTask(item.task.id, 'collect', '批量启动资料收集', item.task.version || 1)
        : effectiveAction === 'assign'
          ? assignAgencyTicket(item.ticket.id, assigneeId, item.ticket.version || 1)
          : transitionAgencyTicket(item.ticket.id, 'in_progress', item.ticket.version || 1, ''), results);
      setResults(next);
      await onComplete();
    } finally {
      setBusy(false);
    }
  }

  if (!candidates.length && !selected.length && !(canAssign && availableTickets.length) && !availablePreparationTasks.length && !availableReminderTasks.length) return null;
  return <details className="operator-batch-panel">
    <summary>批量处理低风险事项</summary>
    <div>
      <label>处理方式<select disabled={busy || results.length > 0} aria-label="批量处理方式" value={effectiveAction} onChange={(event) => { setAction(event.target.value as 'start' | 'assign' | 'prepare' | 'remind'); setSelected([]); operationId.current = ''; }}>
        {availableTickets.length ? <option value="start">开始处理咨询</option> : null}
        {canAssign && availableTickets.length ? <option value="assign">分配负责人</option> : null}
        {availablePreparationTasks.length ? <option value="prepare">启动资料收集</option> : null}
        {availableReminderTasks.length ? <option value="remind">发送站内资料提醒</option> : null}
      </select></label>
      {effectiveAction === 'assign' ? <label>负责人<select aria-label="批量负责人" disabled={busy || results.length > 0} value={assigneeId} onChange={(event) => { setAssigneeId(event.target.value); setSelected([]); }}>
        <option value="">请选择负责人</option>
        {team.map((member) => <option key={member.id} value={member.id}>{member.name}{member.id === bootstrap.currentUser.id ? '（我）' : ''}</option>)}
      </select></label> : null}
      <WorkspaceButton disabled={busy || results.length > 0} onClick={() => setSelected(candidates)}>选择当前范围 {candidates.length} 项</WorkspaceButton>
      <p>已选 {selected.length} 项 · {effectiveAction === 'start' ? '由您开始处理客户咨询' : effectiveAction === 'assign' ? `负责人设为${assignee?.name || '待选择'}` : effectiveAction === 'remind' ? '逐项写入客户工作台并保留送达审计' : '逐项进入资料收集，不执行正式申报或入账'}</p>
      <div className="operator-batch-selection">{candidates.map((item) => <label key={item.key}>
        <input type="checkbox" disabled={busy || results.length > 0} checked={selected.some((entry) => entry.key === item.key)} onChange={(event) => setSelected(event.target.checked ? [...selected, item] : selected.filter((entry) => entry.key !== item.key))} />{item.label}
      </label>)}</div>
      <WorkspaceButton variant="primary" disabled={busy || !selected.length || (effectiveAction === 'assign' && !assignee) || (results.length > 0 && results.every((result) => result.status === 'succeeded'))} onClick={() => void execute()}>
        {busy ? '正在逐项处理' : results.length ? '仅重试失败项' : `${effectiveAction === 'start' ? '开始处理' : effectiveAction === 'assign' ? '分配' : effectiveAction === 'remind' ? '发送站内资料提醒' : '启动资料收集'} ${selected.length} 项`}
      </WorkspaceButton>
      {results.length ? <><ul aria-label="批量处理结果">{results.map((result) => <li key={result.key}>{selected.find((item) => item.key === result.key)?.label}：{result.message}</li>)}</ul><WorkspaceButton disabled={busy} onClick={() => { setResults([]); setSelected([]); operationId.current = ''; }}>结束本批次</WorkspaceButton></> : null}
    </div>
  </details>;
}
