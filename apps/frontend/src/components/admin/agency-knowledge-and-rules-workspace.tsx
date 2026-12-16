'use client';

import { useState } from 'react';
import { AgencyKnowledgeCenter, type AgencyContentKind } from './agency-knowledge-center';
import { AgencyStandardConfigurationCenter } from './agency-standard-configuration-center';

const sections: Array<{ id: AgencyContentKind; label: string }> = [
  { id: 'pricing', label: '项目与价格' },
  { id: 'contract', label: '合同' },
  { id: 'process', label: '服务流程' },
  { id: 'knowledge', label: '常用知识' }
];

export function AgencyKnowledgeAndRulesWorkspace({
  enterprises
}: {
  enterprises: Array<{ id: string; name: string }>;
}) {
  const [section, setSection] = useState<AgencyContentKind>('pricing');
  const [processView, setProcessView] = useState<'standard' | 'organization'>('standard');
  return (
    <div className="management-workspace agency-combined-settings">
      <div className="workspace-segmented-control" role="group" aria-label="服务内容">
        {sections.map((item) => <button key={item.id} type="button" data-active={section === item.id} onClick={() => setSection(item.id)}>{item.label}</button>)}
      </div>
      {section === 'process' ? <>
        <div className="flex min-h-10 items-center justify-end">
          <button type="button" className="management-button-secondary" onClick={() => setProcessView((current) => current === 'standard' ? 'organization' : 'standard')}>
            {processView === 'standard' ? '机构补充流程' : '使用标准流程'}
          </button>
        </div>
        {processView === 'standard' ? <AgencyStandardConfigurationCenter /> : <AgencyKnowledgeCenter enterprises={enterprises} kind="process" />}
      </> : <AgencyKnowledgeCenter key={section} enterprises={enterprises} kind={section} />}
    </div>
  );
}
