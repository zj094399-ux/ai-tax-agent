import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
const demo = process.argv.includes('--demo');
const root = new URL('../apps/backend/private-runtime/' + (demo ? 'demo/' : ''), import.meta.url);
for (const dir of ['backups','wal','secrets','logs']) mkdirSync(new URL(dir, root), {recursive:true,mode:0o700});
const config = {
  COMPOSE_PROJECT_NAME:'tax-local', BACKEND_IMAGE:'tax-local-backend', FRONTEND_IMAGE:'tax-local-frontend',
  NODE_ENV:'development', PRODUCTION_READINESS_REQUIRED:'false', ZHANGLING_DEPLOYMENT_TARGET:'local',
  TRUSTED_WEB_ORIGINS:'http://127.0.0.1:8080', POSTGRES_DB:'tax_local', POSTGRES_USER:'tax_local',
  POSTGRES_PORT:'127.0.0.1:15432', T77_SECRET_CONTAINER_GID:'1000',
  T77_SECRET_HOST_PATH:'./private-runtime/secrets', BACKUP_HOST_PATH:'./private-runtime/backups',
  WAL_ARCHIVE_HOST_PATH:'./private-runtime/wal', PLATFORM_ADMIN_USERNAME:'local-admin',
  BACKUP_ENCRYPTION_KEY:randomBytes(32).toString('base64'),
  ENCRYPTION_KEY:randomBytes(32).toString('hex'), TOKEN_SECRET:randomBytes(48).toString('hex')
};
for (const key of ['POSTGRES_PASSWORD','CUSTOMER_INITIAL_PASSWORD','SERVICE_INITIAL_PASSWORD','ADMIN_INITIAL_PASSWORD','PLATFORM_ADMIN_INITIAL_PASSWORD']) {
  config[key]='Az9!'+randomBytes(16).toString('hex');
}
if (demo) Object.assign(config, {
  COMPOSE_PROJECT_NAME:'tax-demo', POSTGRES_DB:'tax_demo', POSTGRES_USER:'tax_demo',
  BACKEND_IMAGE:'tax-demo-backend', FRONTEND_IMAGE:'tax-demo-frontend',
  APP_PORT:'127.0.0.1:13001', FRONTEND_PORT:'127.0.0.1:18080', POSTGRES_PORT:'127.0.0.1:25432',
  TRUSTED_WEB_ORIGINS:'http://127.0.0.1:18080', LOCAL_LOG_PATH:'./private-runtime/demo/logs',
  T77_SECRET_HOST_PATH:'./private-runtime/demo/secrets', BACKUP_HOST_PATH:'./private-runtime/demo/backups',
  WAL_ARCHIVE_HOST_PATH:'./private-runtime/demo/wal'
});
try {
  writeFileSync(new URL('.env.local',root),Object.entries(config).map(([k,v])=>k+'='+v+'\n').join(''),{flag:'wx',mode:0o600});
  console.log('本地配置已生成');
} catch(error) {
  if(error.code!=='EEXIST') throw error;
  console.log('保留已有配置');
}
