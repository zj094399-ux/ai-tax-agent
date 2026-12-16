# 参与开发

请在独立分支提交小范围变更，说明影响的角色、复现步骤和验证结果。仅使用合成测试数据。请保留租户隔离、人工审批、回执与审计逻辑。

在根目录使用 Node.js 24 执行以下检查。

```bash
npm ci --ignore-scripts
node --run build:contract
node apps/frontend/scripts/validate-public-website.mjs
node --run build:frontend
node scripts/check-public-files.mjs
(cd apps/backend && node --test server/t81-credit-domain*.test.js server/login-captcha.test.js server/wecom/postgres-control-service.test.js)
```

Docker 演示验收见 README。历史生产运维脚本面向原部署拓扑，不属于本地启动流程，请勿直接在现有服务器执行。
