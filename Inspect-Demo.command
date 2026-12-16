#!/bin/zsh
set -eu
set -o pipefail
cd "${0:A:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
dir=apps/backend/private-runtime/demo
[[ -f "$dir/.env.local" ]] || { echo '尚未创建演示配置'; exit 1; }
compose=(docker --context desktop-linux compose -p tax-demo --env-file "$dir/.env.local" -f apps/backend/docker-compose.yml)
"${compose[@]}" config --format json | node scripts/check-local-compose.mjs tax-demo
echo '演示目录占用'
du -sh "$dir/backups" "$dir/wal" "$dir/logs"
if [[ ${1:-} == --check ]]; then exit 0; fi
"${compose[@]}" ps
"${compose[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U tax_demo -d tax_demo <<'SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SELECT current_database(), pg_size_pretty(pg_database_size(current_database()));
SELECT '机构' AS 类别,count(*) AS 总条数,count(*) FILTER (WHERE id='tenant_demo') AS 演示机构相关 FROM organizations
UNION ALL SELECT '企业',count(*),count(*) FILTER (WHERE organization_id='tenant_demo') FROM enterprises
UNION ALL SELECT '账号',count(*),count(*) FILTER (WHERE organization_id='tenant_demo') FROM users
UNION ALL SELECT '会话',count(*),count(*) FILTER (WHERE organization_id='tenant_demo') FROM conversations
UNION ALL SELECT '知识条目',count(*),count(*) FILTER (WHERE organization_id='tenant_demo') FROM knowledge_entries;
ROLLBACK;
SQL
