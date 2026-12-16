import {readCaptchaCode} from '../apps/backend/tests/helpers/login-captcha.js';
import assert from 'node:assert/strict';
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.POSTGRES_DB,'tax_demo');
const base = 'http://127.0.0.1:13001/api/auth/';
for (const [username,password] of [['agency_demo',process.env.ADMIN_INITIAL_PASSWORD],['customer_demo',process.env.CUSTOMER_INITIAL_PASSWORD]]) {
  const captcha = await (await fetch(base+'captcha')).json();
  const response = await fetch(base+'login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username,password,captchaId:captcha.captchaId,captchaCode:readCaptchaCode(captcha.image)})});
  assert.equal(response.status,200);
  assert.ok((await response.json()).user?.token);
  console.log(username+' login OK');
}
