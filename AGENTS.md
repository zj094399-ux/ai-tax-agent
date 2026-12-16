# 帐灵项目开发基线

## 产品边界

- 帐灵是面向代理记账公司的 AI 财税辅助 SaaS 与数字员工平台。
- 目标客户是代理记账公司、财税服务公司及具备财税交付团队的企业服务机构。
- 帐灵不直接承接代理记账业务，不与终端企业签署代理记账合同，不承担会计、申报或鉴证责任。
- AI 输出只能作为建议、草稿、风险提示、任务或经授权确认后的执行指令。
- 正式开票、入账、申报、红冲、作废和批量提交必须经过授权人员审核，并保留审计记录。

## 帐灵 1.0 范围

- 核心 Agent：客户服务员工、开票员工、做账员工、财税主管。
- 企业客户使用端：极简对话、资料提交、开票需求、进度查询、结果接收、人工转接。
- 财税运营中心：任务、开票草稿、票据与凭证草稿、异常、人工审核和执行记录。
- 管理员后台：租户、企业、用户、角色、Agent、API、知识库、规则和审计配置。
- 不在 1.0 内实现无人审核自动申报、未经审核正式入账或全部 8 个 Agent。

## 当前技术栈

- 前端：原生 HTML、CSS、浏览器 JavaScript。
- 后端：Node.js 24、原生 `node:http`、ES Modules。
- 数据：`node:sqlite` SQLite，JSON 作为迁移源和应急回退。
- 测试：Node.js 内置 `node:test`。
- 当前 AI/Agent：规则、关键词、知识库和模拟工具组合，尚无真实大模型 Provider。

## 主要目录

- `src/`：浏览器端单页应用与样式。
- `server/`：HTTP 服务、业务逻辑、存储和测试。
- `data/`：当前原型数据；不得提交真实客户数据或凭据。
- `scripts/`：生产初始化脚本。
- `.agents/skills/`：帐灵项目级 Codex Skills。
- `docs/`：产品、架构、安全、测试和审计文档。

## 开发命令

系统需使用 Node.js 24 或更高版本。

```bash
node server/index.js
node --check server/index.js
node --check server/logic.js
node --check server/storage.js
node --check src/app.js
node --test server/*.test.js
```

`package.json` 对应命令为 `npm run dev`、`npm run build` 和 `npm test`。

## 环境变量

- 从 `.env.example` 创建本地配置，真实 `.env*` 不得提交。
- 密钥、Token、初始密码和数据库路径只能来自环境变量或密钥管理服务。
- 开发、测试、生产必须使用独立数据库、密钥和第三方接口配置。
- 禁止把 API Key 保存到前端、日志、Git、知识库或业务数据中。

## 工程与安全规则

- 先审计再修改，优先保留可运行代码，禁止无依据整体重写。
- 修改范围应小、可测试、可回滚，不覆盖用户未提交变更。
- 所有请求必须在后端完成认证、角色权限、租户和资源归属校验。
- 租户身份必须来自可信会话，禁止信任请求体中的 `tenantId` 或 `actorId`。
- 静态目录不得包含数据库、源码、日志、备份、上传文件或凭据。
- 业务输入必须结构化校验；敏感日志需脱敏；错误响应不得泄露内部信息。
- 财税规则必须记录地区、适用期间、版本、来源和审核状态，并具有测试用例。
- 第三方能力通过 Provider Adapter 接入，必须支持超时、重试边界、幂等、审计和人工接管。

## 禁止事项

- 不删除现有模块或数据，除非产品负责人明确批准迁移方案。
- 不把模拟接口、硬编码规则或演示结果描述为真实能力。
- 不调用收费 API，不接入真实客户数据，不执行真实开票、入账或申报。
- 不绕过人工审批，不自动覆盖人工结论，不使用强制推送。
- 不提交 `.env`、凭据、数据库、备份、日志、上传文件或构建产物。

## 文档索引

- 产品定位与范围：`docs/00-product-positioning.md`、`docs/01-zhangling-v1-scope.md`
- 架构、Agent、权限与数据：`docs/02-system-architecture.md` 至 `docs/06-data-model.md`
- 安全、路线图和测试：`docs/07-security-compliance.md` 至 `docs/09-testing-acceptance.md`
- 当前审计与下一阶段任务：`docs/10-current-code-audit.md`、`docs/11-next-sprint-tasks.md`
