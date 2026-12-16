# AI 财税员工

[![Docker 验收](https://github.com/zj094399-ux/ai-tax-agent/actions/workflows/docker.yml/badge.svg)](https://github.com/zj094399-ux/ai-tax-agent/actions/workflows/docker.yml)

面向代理记账机构的自托管平台。企业提交需求，财税人员核对资料与 AI 草稿，在外部系统办理后上传回执，主管复核后归档。项目提供企业端、财税工作台、机构管理和平台运营四个界面。

**当前为测试版。** 只使用虚构数据。开票、入账和申报必须经授权人员审核。模型和真实业务接口默认不作为演示前提，接入第三方服务可能产生费用。

## 先体验演示环境

安装 Node.js 24、Docker 和 Docker Compose v2。在仓库根目录操作。Mac 使用 Docker Desktop 时可直接双击 **Start-Demo.command**。Linux 或 macOS 也可以运行以下命令。

```bash
node scripts/init-local.mjs --demo
demo() { docker compose -p tax-demo --env-file apps/backend/private-runtime/demo/.env.local -f apps/backend/docker-compose.yml "$@"; }
demo config --format json | node scripts/check-local-compose.mjs tax-demo
demo build app frontend
demo up -d --no-build --wait --wait-timeout 240
demo exec -T app node apps/backend/scripts/seed-local-demo.mjs
```

打开 [演示登录页](http://127.0.0.1:18080/login)。初始密码在本机的 `apps/backend/private-runtime/demo/.env.local`。首次登录按页面提示修改密码，之后使用新密码。请勿分享配置文件、验证码或完整日志。

| 角色 | 用户名 | 初始密码字段 |
| --- | --- | --- |
| 机构管理员 | agency_demo | ADMIN_INITIAL_PASSWORD |
| 企业客户 | customer_demo | CUSTOMER_INITIAL_PASSWORD |

首次初始化创建虚构机构、企业、账号、会话与示例知识。已有机构时跳过初始化。重新运行不会重置密码。使用上面的终端命令启动后，在同一终端运行 `demo stop` 停止服务并保留数据。

## 自用与演示数据隔离

| 环境 | Compose 项目 | 前端 | 后端 | PostgreSQL |
| --- | --- | --- | --- | --- |
| 演示 | tax-demo | 18080 | 13001 | 25432 |
| 自用开发 | tax-local | 8080 | 3001 | 15432 |

Mac 双击 Start-Local.command 可启动独立开发环境。它不自动创建演示机构。需要体验账号时请选择演示环境。两者都仅绑定本机，关闭了生产就绪检查，不可直接开放到公网。企业微信接入需要把 PUBLIC_APP_URL 配置为自己的 HTTPS 站点源地址。

Inspect-Demo.command 只统计演示库和本地备份、归档、日志占用。停止服务不会清除数据库。删除前应核对项目、卷、备份和归档范围，避免误删自用数据。请勿全局清理 Docker。

## 参与开发

- [贡献指南](CONTRIBUTING.md) 包含本地检查命令。
- [安全说明](SECURITY.md) 说明如何报告问题和保护数据。
- [依赖清单](DEPENDENCIES.tsv) 列出锁文件中的第三方组件，含按平台选择的可选依赖。

自有代码采用 [Apache License 2.0](LICENSE)。第三方依赖沿用各自许可。仓库提供源码，不分发预构建镜像。重新分发二进制文件时请核对实际打包的依赖和相应许可，包括 sharp 的 libvips 组件。
