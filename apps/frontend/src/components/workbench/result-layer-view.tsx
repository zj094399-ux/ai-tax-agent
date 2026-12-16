import type { OperatorAiArtifact } from '@/lib/operator-task-api';
import type {
  OperatorResultEvidenceRef,
  OperatorResultLayer,
  OperatorResultLayerType
} from '@/lib/result-layer-types';

type ResultLayerViewProps = {
  artifact: OperatorAiArtifact;
  layers: OperatorResultLayer[];
  resolveActorName: (actorId: string) => string;
};

const stageDefinitions: Array<{
  key: 'ai' | 'human' | 'authorized' | 'formal';
  label: string;
  layerTypes: OperatorResultLayerType[];
}> = [
  { key: 'ai', label: 'AI 建议', layerTypes: ['ai_suggestion', 'ai_draft', 'pending_human_confirmation'] },
  { key: 'human', label: '客户确认', layerTypes: ['human_review_result'] },
  { key: 'authorized', label: '已授权', layerTypes: ['authorized_instruction'] },
  { key: 'formal', label: '正式结果', layerTypes: ['final_result'] }
];

export function ResultLayerView({
  artifact,
  layers,
  resolveActorName
}: ResultLayerViewProps) {
  const currentLayer = layers.at(-1) || legacyResultLayerForArtifact(artifact);
  const status = resultLayerStatus(currentLayer);
  const attentionItems = humanAttentionItems(artifact, currentLayer);
  const evidence = uniqueEvidence(layers);
  const formalResult = [...layers].reverse().find((layer) => layer.isFormalResult) || null;
  const humanRevision = artifact.humanRevision;

  return (
    <section
      className="operator-result-layer-view"
      data-current-layer={currentLayer.layerType}
      data-formal={currentLayer.isFormalResult}
    >
      <div className="result-layer-status" data-tone={status.tone}>
        <div>
          <span>{status.eyebrow}</span>
          <strong>{status.title}</strong>
        </div>
        <p>{status.detail}</p>
      </div>

      <ol className="result-layer-stages" aria-label="结果形成阶段">
        {stageDefinitions.map((stage, index) => {
          const state = stageState(stage.key, layers, currentLayer, index);
          return (
            <li
              key={stage.key}
              className="result-layer-stage"
              data-stage={stage.key}
              data-state={state}
            >
              <span aria-hidden="true">{state === 'done' ? '✓' : index + 1}</span>
              <strong>{stage.label}</strong>
            </li>
          );
        })}
      </ol>

      {attentionItems.length ? (
        <section className="result-layer-attention">
          <div className="result-layer-section-heading">
            <strong>需要人工判断</strong>
            <span>{attentionItems.length} 项</span>
          </div>
          <ul>
            {attentionItems.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </section>
      ) : null}

      {humanRevision?.changedFields.length ? (
        <section className="result-layer-revision">
          <div className="result-layer-section-heading">
            <strong>人工修改</strong>
            <span>{humanRevision.changedFields.length} 项</span>
          </div>
          <div className="result-layer-revision-meta">
            <span>修改人：{resolveActorName(humanRevision.modifiedBy)}</span>
            <span>修改原因：{humanRevision.reason || '未填写'}</span>
          </div>
          <div className="result-layer-diff-list">
            {humanRevision.changedFields.map((field, index) => (
              <article key={field}>
                <strong>{changedFieldLabel(field, index)}</strong>
                <dl>
                  <div>
                    <dt>修改前</dt>
                    <dd>{displayValue(humanRevision.before[field])}</dd>
                  </div>
                  <div>
                    <dt>修改后</dt>
                    <dd>{displayValue(humanRevision.after[field])}</dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {formalResult ? (
        <section className="result-layer-formal">
          <div className="result-layer-section-heading">
            <strong>正式结果</strong>
            <span>已留痕</span>
          </div>
          <dl>
            <div>
              <dt>结果来源</dt>
              <dd>{resultSourceLabel(formalResult.sourceType)}</dd>
            </div>
            <div>
              <dt>执行人</dt>
              <dd>{resolveActorName(formalResult.execution?.completedBy || '')}</dd>
            </div>
            <div>
              <dt>完成方式</dt>
              <dd>{executionModeLabel(formalResult.executionMode)}</dd>
            </div>
            <div>
              <dt>回执依据</dt>
              <dd>{formalResult.provenance.evidenceRefs.length} 项可核对记录</dd>
            </div>
          </dl>
        </section>
      ) : null}

      <details className="result-layer-evidence">
        <summary>
          <span>查看依据与来源</span>
          <small>{evidence.length ? `${evidence.length} 项` : '暂无依据'}</small>
        </summary>
        {evidence.length ? (
          <ul>
            {evidence.map((entry) => (
              <li key={`${entry.resourceType}:${entry.resourceId}:${entry.version}`}>
                <strong>{evidenceTypeLabel(entry.resourceType)}</strong>
                <span>第 {entry.version} 次修改 · 已关联，可供人工核对</span>
              </li>
            ))}
          </ul>
        ) : (
          <p>缺少可核对依据，系统不会把当前内容作为正式结果。</p>
        )}
      </details>
    </section>
  );
}

export function legacyResultLayerForArtifact(artifact: OperatorAiArtifact): OperatorResultLayer {
  return {
    schemaVersion: '2026-07-20.result-layer.v1',
    layerType: artifact.reviewStatus === 'pending_review' ? 'ai_suggestion' : 'human_review_result',
    sourceType: artifact.reviewStatus === 'pending_review' ? 'ai_generated' : 'human_reviewed',
    executionMode: 'none',
    displayStatus: artifact.reviewStatus === 'pending_review' ? 'ai_output_pending_review' : artifact.reviewStatus,
    isFormalResult: false,
    legalEffect: false,
    requiresHumanConfirmation: artifact.reviewStatus === 'pending_review',
    provenance: {
      capabilityId: artifact.businessCapabilityId || '',
      tenantId: '',
      enterpriseId: artifact.enterpriseId,
      taskId: artifact.taskId || artifact.artifactId,
      version: artifact.contentVersion || 1,
      evidenceRefs: artifact.sourceRefs.map((source) => ({
        resourceType: source.resourceType,
        resourceId: source.resourceId,
        version: source.version || 1
      }))
    },
    humanReview: artifact.reviewStatus === 'pending_review'
      ? null
      : {
          status: artifact.reviewStatus,
          reviewerId: artifact.reviewerId,
          comment: artifact.reviewComment
        },
    execution: null,
    safeFailure: null
  };
}

function resultLayerStatus(layer: OperatorResultLayer) {
  if (layer.executionMode === 'sandbox_validation') {
    return {
      tone: 'sandbox',
      eyebrow: '验证环境',
      title: '沙箱验证',
      detail: '仅验证办理链路，不是正式结果，也不会影响企业财税数据。'
    };
  }
  if (layer.isFormalResult) {
    return {
      tone: 'formal',
      eyebrow: '最终结论',
      title: '正式结果已形成',
      detail: '结果来自已确认办理或正式账务服务，可继续核对执行人和回执依据。'
    };
  }
  if (layer.layerType === 'authorized_instruction') {
    return {
      tone: 'authorized',
      eyebrow: '执行控制',
      title: '已授权，等待人工确认办理',
      detail: '授权不等于完成，只有取得真实写入结果或外部回执后才会形成正式结果。'
    };
  }
  if (layer.layerType === 'human_review_result') {
    return {
      tone: 'human',
      eyebrow: '人工责任',
      title: '客户确认已记录',
      detail: '审核结论已留痕，但尚未形成正式执行结果。'
    };
  }
  if (layer.safeFailure || layer.layerType === 'pending_human_confirmation') {
    return {
      tone: 'attention',
      eyebrow: '安全停止',
      title: '等待人工确认',
      detail: safeFailureLabel(layer.safeFailure?.code)
    };
  }
  return {
    tone: 'ai',
    eyebrow: '智能整理',
    title: 'AI 建议，等待客户确认',
    detail: '请核对原始资料和判断依据；AI 内容不会直接写入正式账务。'
  };
}

function stageState(
  stageKey: 'ai' | 'human' | 'authorized' | 'formal',
  layers: OperatorResultLayer[],
  currentLayer: OperatorResultLayer,
  stageIndex: number
) {
  const reached = stageDefinitions.findIndex((stage) => (
    stage.layerTypes.includes(currentLayer.layerType)
    || (stage.key === 'formal' && currentLayer.isFormalResult)
  ));
  const stageHasLayer = layers.some((layer) => (
    stageDefinitions.find((stage) => stage.key === stageKey)?.layerTypes.includes(layer.layerType)
    || (stageKey === 'formal' && layer.isFormalResult)
  ));
  if (stageIndex < reached || (stageHasLayer && stageIndex !== reached)) return 'done';
  if (stageIndex === reached) return 'current';
  return 'waiting';
}

function humanAttentionItems(artifact: OperatorAiArtifact, layer: OperatorResultLayer) {
  const items = new Set<string>();
  if (layer.safeFailure?.code) items.add(safeFailureLabel(layer.safeFailure.code));
  for (const key of ['missingInformation', 'riskInformation', 'risks', 'pendingHumanConfirmation']) {
    const value = artifact.outputPayload[key];
    if (Array.isArray(value)) {
      for (const entry of value) {
        const text = displayValue(entry);
        if (text !== '未提供') items.add(text);
      }
    } else if (value) {
      const text = displayValue(value);
      if (text !== '未提供') items.add(text);
    }
  }
  return [...items];
}

function uniqueEvidence(layers: OperatorResultLayer[]) {
  const evidence = new Map<string, OperatorResultEvidenceRef>();
  for (const layer of layers) {
    for (const entry of layer.provenance.evidenceRefs) {
      evidence.set(`${entry.resourceType}:${entry.resourceId}:${entry.version}`, entry);
    }
  }
  return [...evidence.values()];
}

function safeFailureLabel(code?: string) {
  const labels: Record<string, string> = {
    KNOWLEDGE_CONFLICT: '知识存在冲突，需要财税人员判断适用口径。',
    MISSING_INFORMATION: '资料不足，需要补齐后再判断。',
    EVIDENCE_REQUIRED: '缺少可核对依据，需要人工确认。'
  };
  return code ? labels[code] || '当前信息无法形成可靠结论，需要人工确认。' : '当前信息无法形成可靠结论，需要人工确认。';
}

function resultSourceLabel(sourceType: OperatorResultLayer['sourceType']) {
  const labels: Record<OperatorResultLayer['sourceType'], string> = {
    customer_provided: '客户原始资料',
    system_recognized: '系统识别',
    rule_derived: '业务规则',
    ai_generated: 'AI 生成',
    human_reviewed: '客户已确认',
    accounting_service: '正式账务服务',
    sandbox_validation: '沙箱验证',
    manual_receipt: '人工办理回执',
    production_provider_receipt: '生产服务回执'
  };
  return labels[sourceType];
}

function executionModeLabel(mode: OperatorResultLayer['executionMode']) {
  const labels: Record<OperatorResultLayer['executionMode'], string> = {
    none: '尚未执行',
    sandbox_validation: '沙箱验证',
    manual_processing: '人工办理',
    accounting_service: '正式账务服务写入',
    production_provider: '生产服务办理'
  };
  return labels[mode];
}

function evidenceTypeLabel(resourceType: string) {
  const labels: Record<string, string> = {
    attachment: '客户资料',
    invoice: '发票资料',
    bank_statement: '银行流水',
    conversation: '沟通记录',
    ai_artifact: 'AI 原始建议',
    voucher_entry: '正式凭证',
    execution_record: '执行记录',
    execution_attempt: '办理记录',
    execution_evidence: '执行回执',
    manual_receipt: '人工回执',
    production_provider_receipt: '生产服务回执',
    provider_receipt: '服务回执',
    vendor_callback: '服务返回记录'
  };
  return labels[resourceType] || '业务依据';
}

function changedFieldLabel(field: string, index: number) {
  const labels: Record<string, string> = {
    summary: '业务摘要',
    period: '所属期间',
    amount: '金额',
    taxAmount: '税额',
    accountCode: '会计科目',
    accountName: '科目名称',
    reviewerNote: '审核说明',
    recommendation: '处理建议',
    missingInformation: '缺失信息',
    riskInformation: '风险信息'
  };
  return labels[field] || `修改内容 ${index + 1}`;
}

function displayValue(value: unknown) {
  if (value === null || value === undefined || value === '') return '未提供';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  try {
    const text = JSON.stringify(value);
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return '内容已更新';
  }
}
