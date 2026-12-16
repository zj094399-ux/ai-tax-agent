import type { Metadata } from 'next';
import { ClientErrorReporter } from '../src/components/observability/client-error-reporter';
import './globals.css';
import './workspace-foundation.css';
import './workspace-detail-system.css';
import './workspace-intelligence-system.css';
import './workspace-operation-system.css';
import './workspace-configuration-system.css';
import './workspace-control-system.css';

export const metadata: Metadata = {
  title: '帐灵 AI 财税任务系统',
  description: '面向代理记账机构的 AI 财税任务系统'
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body>
        <ClientErrorReporter />
        {children}
      </body>
    </html>
  );
}
