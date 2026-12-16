import {execFileSync} from 'node:child_process';
import {readFileSync,lstatSync} from 'node:fs';
const files=execFileSync('git',['ls-files','-co','--exclude-standard','-z']).toString().split('\0').filter(Boolean);
if (!files.includes('package.json')) throw Error('请在项目根目录运行');
let blocked=0,assets=0;
for(const file of files){
 const stat=lstatSync(file);
 if(!stat.isFile() || /(^|\/)(private-runtime|logs|uploads|backups?|secrets|node_modules|\.next|out|credentials)(\/|$)|(^|\/)\.env(?!\.example$)(\.|$)|\.(sqlite3?(-.*)?|db|pem|p12|key|dump|bak|log|tar|gz|zip|csv|xlsx?)$/i.test(file)){
   console.error('检查文件路径',file);blocked++;continue;
 }
 const buf=readFileSync(file);
 if(buf.includes(0)){assets++;console.log('需人工核对二进制文件',file);continue;}
 if(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]{30,}|(?:postgresql|postgres):\/\/[^\s/:]+:(?!\$\{POSTGRES_PASSWORD\}@)[^\s@]+@/i.test(buf.toString())){
   console.error('疑似凭据，请复核',file);blocked++;
 }
}
console.log({files:files.length,assets,blocked});
if(blocked)process.exitCode=1;
