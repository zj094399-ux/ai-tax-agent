import {readFileSync, existsSync, lstatSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
const c=JSON.parse(readFileSync(0,'utf8'));
const project=process.argv[2];
const demo=project==='tax-demo';
function check(ok,field) { if(!ok) throw Error('本地隔离检查未通过 '+field); }
check(['tax-demo','tax-local'].includes(project)&&c.name===project,'项目名');
const db=demo?'tax_demo':'tax_local';
const base=resolve('apps/backend');
const dir=resolve(base,'private-runtime',demo?'demo':'');
for(const name of ['app','backup','postgres']){
  const env=c.services[name].environment;
  check(env.POSTGRES_DB===db && env.POSTGRES_USER===db && !env.DATABASE_URL && !env.POSTGRES_URL,name+' 数据库');
  if(name!=='postgres') check(env.POSTGRES_HOST==='postgres',name+' 数据库地址');
}
check(c.volumes['zhangling-postgres-data'].name===project+'_zhangling-postgres-data','数据卷');
const ports=demo?{app:13001,postgres:25432,frontend:18080}:{app:3001,postgres:15432,frontend:8080};
for(const [name,port] of Object.entries(ports)){
 const p=c.services[name].ports;
 check(p.length===1 && p[0].host_ip==='127.0.0.1' && Number(p[0].published)===port,name+' 端口');
}
for(const service of Object.values(c.services)) for(const v of service.volumes||[]){
 if(v.type==='volume'){
   check(v.source==='zhangling-postgres-data' && service===c.services.postgres,'卷挂载');
   continue;
 }
 const expected={'/app/backups':dir+'/backups','/wal-archive':dir+'/wal','/var/lib/postgresql/wal-archive':dir+'/wal','/app/logs':(demo?dir:base)+'/logs','/run/secrets':dir+'/secrets'};
 check(v.type==='bind' && expected[v.target]===v.source,'挂载 '+v.target);
 for(let path=v.source;path!==base;path=dirname(path)) if(existsSync(path)) check(!lstatSync(path).isSymbolicLink(),'链接目录');
}
console.log(project+' 数据库、端口与挂载检查通过');
