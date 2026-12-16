# AI 财税员工

面向代理记账机构的自托管协作平台。企业提交需求，财税人员审核 AI 草稿，在外部系统办理后上传回执，由主管复核归档。正式开票、入账和申报须经授权人员审核。

当前为本地开源准备版，尚未完成独立部署验收。请仅使用虚构数据。模型、OCR 等外部服务可能另行收费。

## 模块

- apps/frontend 包括企业端、财税工作台、机构管理和平台运营界面。
- apps/backend 包括任务、审批、凭证、权限、模型适配和可选积分管理。
- packages/api-contract 保存前后端接口约定。

## 本地验证

使用 Node.js 24 在项目根目录运行以下命令，无需配置外部服务。

```sh
node --test apps/backend/server/t81-credit-domain*.test.js
```

该测试覆盖积分预留、幂等、租户边界和无套餐机构。新机构无需计费时应保持未绑定。已启用计费后再停用可能阻止新任务，请勿直接修改存量账本。

## 授权

项目自有代码拟采用 Apache-2.0，见 LICENSE。第三方依赖沿用各自许可，DEPENDENCIES.tsv 为锁文件清单。图片及第三方内容的再分发授权待核验。

## 本地 Docker 试运行

在项目根目录使用 Node.js 24 和 Docker Compose v2。先确认 8080、3001、15432 端口空闲。仅使用虚构数据。

```sh
node scripts/init-local.mjs
docker compose --env-file apps/backend/private-runtime/.env.local -f apps/backend/docker-compose.yml config --quiet
docker compose --env-file apps/backend/private-runtime/.env.local -f apps/backend/docker-compose.yml up --build -d
docker compose --env-file apps/backend/private-runtime/.env.local -f apps/backend/docker-compose.yml ps
```

所有服务就绪后访问 http://127.0.0.1:8080/login 。初始化脚本随机生成本地凭据，重复运行保留原值。请妥善保存 apps/backend/private-runtime/.env.local，勿上传该文件或分享完整的 Compose 配置输出。开发配置关闭生产就绪检查，禁止公网使用。容器启动与登录仍待实机验证。

企业微信默认未配置。使用时在本地配置中设置 PUBLIC_APP_URL 为自己的 HTTPS 站点源地址，不带路径，然后重建应用容器。部署示例中的 tax.example 为保留示例域名。

## Docker 演示数据隔离

Mac 上双击 Start-Demo.command，使用独立的 tax-demo 项目。浏览器地址为 http://127.0.0.1:18080/login 。仅在没有机构记录时初始化虚构机构、企业、会话和示例知识。机构账号 agency_demo 与企业账号 customer_demo 的初始密码分别对应 apps/backend/private-runtime/demo/.env.local 的 ADMIN_INITIAL_PASSWORD 与 CUSTOMER_INITIAL_PASSWORD。请勿录入真实业务数据。

Start-Local.command 使用 tax-local 项目，不调用演示初始化。两套环境的数据库卷、端口、日志、备份和密钥分开。停止容器仍会保留数据。清理前应分别核对演示卷、备份目录和归档日志，切勿全局清理 Docker。已有项目的历史数据不会自动迁移或删除。
