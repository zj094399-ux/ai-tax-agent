import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresBootstrapService } from './bootstrap/postgres-service.js';

test('postgres bootstrap uses authenticated actor scope and preserves DTO contract', async () => {
  const repository={async load(actor){assert.equal(actor.organizationId,'org_a');return{organizations:[{id:'org_a',name:'机构甲'}],enterprises:[],users:[],sessions:[],tickets:[],invoices:[]};}};
  const service=new PostgresBootstrapService(repository,{async authenticate(){return{actor:{id:'user_a',organizationId:'org_a',role:'service',roles:['finance_operator'],permissions:[],mustChangePassword:false},session:{authenticationLevel:'full'}};}});
  const result=await service.get('token');
  assert.equal(result.organization.id,'org_a');
  assert.equal(result.currentUser.id,'user_a');
  assert.equal(Array.isArray(result.businessCases),true);
});

test('postgres bootstrap coalesces only concurrent loads without cloning shared read collections', async () => {
  let releaseFirstLoad;
  let loadCount = 0;
  const firstLoad = new Promise((resolve) => { releaseFirstLoad = resolve; });
  const repository = {
    async load() {
      loadCount += 1;
      if (loadCount === 1) await firstLoad;
      return { organizations: [{ id: 'org_a', name: '机构甲' }], enterprises: [], users: [], sessions: [], tickets: [], invoices: [] };
    }
  };
  const authService = {
    async authenticate() {
      return {
        actor: { id: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'], permissions: [], mustChangePassword: false },
        session: { authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresBootstrapService(repository, authService);
  const first = service.get('token-a');
  const second = service.get('token-b');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loadCount, 1);
  releaseFirstLoad();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.notEqual(firstResult, secondResult);
  assert.equal(firstResult.organizations, secondResult.organizations);
  firstResult.settings = { localOnly: true };
  assert.deepEqual(secondResult.settings, {});

  await service.get('token-c');
  assert.equal(loadCount, 2);
});

test('postgres bootstrap serializes the same concurrent credential only once', async () => {
  let releaseAuthentication;
  let authenticationCount = 0;
  let loadCount = 0;
  const authentication = new Promise((resolve) => { releaseAuthentication = resolve; });
  const repository = {
    async load() {
      loadCount += 1;
      return { organizations: [{ id: 'org_a', name: '机构甲' }], enterprises: [], users: [], sessions: [], tickets: [], invoices: [] };
    }
  };
  const authService = {
    async authenticate() {
      authenticationCount += 1;
      await authentication;
      return {
        actor: { id: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'], permissions: [], mustChangePassword: false },
        session: { authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresBootstrapService(repository, authService);
  const first = service.getSerialized('same-token');
  const second = service.getSerialized('same-token');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authenticationCount, 1);
  assert.equal(service.inflightSerializedResponses.has('same-token'), false);
  releaseAuthentication();
  const [firstBody, secondBody] = await Promise.all([first, second]);
  assert.equal(firstBody, secondBody);
  assert.equal(JSON.parse(firstBody).currentUser.id, 'user_a');
  assert.equal(loadCount, 1);

  await service.getSerialized('same-token');
  assert.equal(authenticationCount, 2);
  assert.equal(loadCount, 2);
});

test('postgres bootstrap route runs before aggregate store loading',()=>{const source=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');const native=source.indexOf('handlePostgresBootstrapApi');const aggregate=source.indexOf('const store = await readStore();',source.indexOf("url.pathname === '/api/bootstrap'"));assert.notEqual(native,-1);assert.equal(native<aggregate,true);});

test('postgres bootstrap route reuses the coalesced serialized response',()=>{const source=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');assert.match(source,/sendSerializedJson\(res, 200, await service\.getSerialized\(requestAuthCredential\(req\)\)\)/);});

test('postgres readiness and metrics are intercepted before aggregate reads',()=>{const source=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');const native=source.indexOf('handlePostgresOperationsReadApi(req, res, url)');const readiness=source.indexOf('/api/readiness');assert.notEqual(native,-1);assert.notEqual(readiness,-1);assert.equal(native<readiness,true);});
