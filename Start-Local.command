#!/bin/zsh
set -eu
set -o pipefail
cd "${0:A:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
umask 077
dir=apps/backend/private-runtime
project=tax-local
api=3001
web=8080
if [[ ${1:-} == --demo ]]; then
  project=tax-demo
  dir=$dir/demo
  api=13001
  web=18080
  shift
  node scripts/init-local.mjs --demo
else
  node scripts/init-local.mjs
fi
compose=(docker --context desktop-linux compose -p "$project" --env-file "$dir/.env.local" -f apps/backend/docker-compose.yml)
"${compose[@]}" config --format json | node scripts/check-local-compose.mjs "$project"
if [[ ${1:-} == --check ]]; then echo '本地配置检查通过'; exit 0; fi
exec > >(tee "$dir/start.log") 2>&1
trap 'echo "启动或检查未完成，请查看 private-runtime/start.log"' ERR
docker --context desktop-linux version --format 'Docker {{.Server.Version}}'
echo '正在构建本地镜像，首次运行需要联网下载依赖。'
"${compose[@]}" build app frontend
"${compose[@]}" up -d --no-build --wait --wait-timeout 240
"${compose[@]}" ps
if [[ $project == tax-demo ]]; then
  "${compose[@]}" exec -T app node apps/backend/scripts/seed-local-demo.mjs
fi
curl --noproxy '*' -fsS --max-time 10 http://127.0.0.1:$api/health/ready | node -e 'let r="";process.stdin.on("data",x=>r+=x).on("end",()=>{if(JSON.parse(r).status!=="ready") process.exit(1)})'
curl --noproxy '*' -fsS --max-time 10 http://127.0.0.1:$web/login -o /dev/null
echo '后端就绪，登录页面可访问。尚未验证账号登录。'
open http://127.0.0.1:$web/login
