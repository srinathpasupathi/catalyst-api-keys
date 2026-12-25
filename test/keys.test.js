'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService, gate, ADMIN } = require('./helpers');

async function start(t, options) {
  const service = await startService(options);
  t.after(service.stop);
  return service;
}
const isUpdate = (table) => (r) => r.path === '/query' && r.body.query.startsWith(`UPDATE ${table} `);

test('the key is shown once and only its hash is stored', async (t) => {
  const { create, use, admin, catalyst } = await start(t);
  const { apiKey, id, key } = await create();
  assert.match(apiKey, /^cak_[0-9a-f]{16}_[0-9a-f]{64}$/);
  assert.equal((await use(apiKey)).status, 200);
  const secret = apiKey.split('_')[2];
  assert.ok(!JSON.stringify([catalyst.tables, catalyst.requests]).includes(secret));
  const listed = (await admin('GET', '/admin/keys')).body;
  assert.deepEqual(listed.keys.map((k) => k.id), [id]);
  assert.ok(!JSON.stringify([listed, key]).includes(catalyst.tables.ApiKeys.rows[0].key_hash));
});

test('admin routes need the admin key, and refuse before Catalyst is called', async (t) => {
  const { call, catalyst } = await start(t);
  for (const [method, path] of [['POST', '/admin/keys'], ['GET', '/admin/keys'], ['POST', '/admin/keys/0123456789abcdef/rotate'],
    ['POST', '/admin/keys/0123456789abcdef/revoke'], ['POST', '/admin/cleanup']]) {
    assert.equal((await call(method, path)).status, 401);
    assert.equal((await call(method, path, undefined, { 'x-admin-key': 'wrong' })).status, 401);
  }
  // Not set up yet: nobody gets in, and the log says why.
  const log = t.mock.method(console, 'error', () => {});
  for (const hash of ['', 'replace-with-sha256-of-the-admin-key']) {
    process.env.ADMIN_KEY_HASH = hash;
    assert.equal((await call('GET', '/admin/keys', undefined, { 'x-admin-key': ADMIN })).status, 503);
    assert.match(log.mock.calls.at(-1).arguments[0], /ADMIN_KEY_HASH is not set/);
  }
  assert.equal(catalyst.requests.length, 0);
});

test('wrong keys all get the same 401', async (t) => {
  const { create, use, call } = await start(t);
  const { apiKey } = await create();
  const wrongSecret = apiKey.slice(0, -1) + (apiKey.endsWith('0') ? '1' : '0');
  const unknownId = `cak_0000000000000000_${'0'.repeat(64)}`;
  const bodies = [];
  for (const k of [wrongSecret, unknownId, 'nonsense', "cak_' OR '1'='1", '']) {
    const r = await use(k);
    assert.equal(r.status, 401);
    bodies.push(r.body.error);
  }
  const none = await call('GET', '/quotes');
  assert.equal(none.status, 401);
  assert.equal(new Set([...bodies, none.body.error]).size, 1);
});

test('scopes: a missing scope is a 403 and costs nothing from the limit', async (t) => {
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create();
  assert.equal((await use(apiKey, 'POST')).status, 403);
  assert.equal(catalyst.tables.RateWindows.rows.length, 0);
  const writer = await create({ scopes: ['quotes:write'] });
  assert.equal((await use(writer.apiKey, 'POST')).status, 200);
  assert.equal((await use(writer.apiKey, 'GET')).status, 403);
});

test('a revoked key stops at the next request, and revoking twice is fine', async (t) => {
  const { create, use, admin } = await start(t);
  const { apiKey, id } = await create();
  assert.equal((await use(apiKey)).status, 200);
  const first = await admin('POST', `/admin/keys/${id}/revoke`);
  assert.equal(first.body.key.status, 'revoked');
  assert.equal((await use(apiKey)).status, 401);
  const second = await admin('POST', `/admin/keys/${id}/revoke`);
  assert.equal(second.status, 200);
  assert.equal(second.body.key.revoked_at, first.body.key.revoked_at);
  assert.equal((await admin('POST', '/admin/keys/0000000000000000/revoke')).status, 404);
  assert.equal((await admin('POST', "/admin/keys/x'y/revoke")).status, 400);
});

test('an expired key is refused', async (t) => {
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create({ expires_in_seconds: 60 });
  assert.equal((await use(apiKey)).status, 200);
  catalyst.tables.ApiKeys.rows[0].expires_at = Date.now() - 1;
  assert.equal((await use(apiKey)).status, 401);
});

test('rotate without grace: the old key stops, the new one keeps the settings and the count', async (t) => {
  const { create, use, admin } = await start(t);
  const old = await create({ limit: 2 });
  assert.equal((await use(old.apiKey)).status, 200);
  const rotated = await admin('POST', `/admin/keys/${old.id}/rotate`);
  assert.equal(rotated.status, 201);
  assert.equal(rotated.body.old_key.rotated_to, rotated.body.key.id);
  assert.deepEqual(rotated.body.key.scopes, ['quotes:read']);
  assert.equal((await use(old.apiKey)).status, 401);
  assert.equal((await use(rotated.body.api_key)).status, 200);
  assert.equal((await use(rotated.body.api_key)).status, 429); // 1 from the old key + 1 = the limit of 2
  assert.equal((await admin('POST', `/admin/keys/${old.id}/rotate`)).status, 409);
});

test('rotate with grace: both keys work, and share one limit', async (t) => {
  const { create, use, admin } = await start(t);
  const old = await create({ limit: 2 });
  const rotated = await admin('POST', `/admin/keys/${old.id}/rotate`, { grace_seconds: 3600 });
  assert.equal((await use(old.apiKey)).status, 200);
  assert.equal((await use(rotated.body.api_key)).status, 200);
  assert.equal((await use(old.apiKey)).status, 429);
});

test('grace never makes a key live longer than it would have', async (t) => {
  const { create, admin } = await start(t);
  const old = await create({ expires_in_seconds: 60 });
  const rotated = await admin('POST', `/admin/keys/${old.id}/rotate`, { grace_seconds: 3600 });
  assert.equal(rotated.body.old_key.expires_at, old.key.expires_at);
  assert.equal(rotated.body.key.expires_at, old.key.expires_at);
});

test('two rotations at the same time: one new key, the other caller gets a 409', async (t) => {
  const { create, admin, catalyst } = await start(t);
  const old = await create();
  catalyst.intercept = gate(2, (r) => r.path === '/table/ApiKeys/row');
  const results = await Promise.all([1, 2].map(() => admin('POST', `/admin/keys/${old.id}/rotate`)));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const { keys } = (await admin('GET', '/admin/keys')).body;
  assert.deepEqual(keys.map((k) => k.status).sort(), ['active', 'expired']);
  const winner = results.find((r) => r.status === 201).body.key.id;
  assert.equal(keys.find((k) => k.status === 'active').id, winner);
});

test('a rotation that stops half way: the next try names the new key, and rotating that one works', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { create, use, admin, catalyst } = await start(t);
  const old = await create();
  catalyst.intercept = (r) => (isUpdate('ApiKeys')(r) ? 'refuse' : undefined);
  assert.equal((await admin('POST', `/admin/keys/${old.id}/rotate`)).status, 503);
  catalyst.intercept = () => {};
  assert.equal((await use(old.apiKey)).status, 200); // the old key still works
  const again = await admin('POST', `/admin/keys/${old.id}/rotate`);
  assert.equal(again.status, 409);
  const unseen = /rotated to ([0-9a-f]{16})/.exec(again.body.error)[1];
  const fresh = await admin('POST', `/admin/keys/${unseen}/rotate`);
  assert.equal(fresh.status, 201);
  assert.equal((await use(fresh.body.api_key)).status, 200);
});

test('a key revoked during its rotation: the new key is revoked too', async (t) => {
  const { create, admin, catalyst } = await start(t);
  const old = await create();
  catalyst.intercept = (r) => {
    if (r.path === '/table/ApiKeys/row') catalyst.tables.ApiKeys.rows[0].revoked_at = Date.now();
  };
  assert.equal((await admin('POST', `/admin/keys/${old.id}/rotate`)).status, 409);
  const { keys } = (await admin('GET', '/admin/keys')).body;
  assert.deepEqual(keys.map((k) => k.status), ['revoked', 'revoked']);
});

test('a revoked key cannot be rotated back to life', async (t) => {
  const { create, admin } = await start(t);
  const { id } = await create();
  await admin('POST', `/admin/keys/${id}/revoke`);
  assert.equal((await admin('POST', `/admin/keys/${id}/rotate`)).status, 409);
});

test('the SDK sends writes twice after a lost answer: create and rotate still succeed once', async (t) => {
  const { create, use, admin, catalyst } = await start(t);
  let inserts = 0;
  catalyst.intercept = (r) => (r.path === '/table/ApiKeys/row' && inserts++ === 0 ? 'lose-answer' : undefined);
  const old = await create();
  assert.equal(inserts, 2);
  assert.equal(catalyst.tables.ApiKeys.rows.length, 1);
  let updates = 0;
  catalyst.intercept = (r) => (isUpdate('ApiKeys')(r) && updates++ === 0 ? 'lose-answer' : undefined);
  const rotated = await admin('POST', `/admin/keys/${old.id}/rotate`);
  assert.equal(updates, 2);
  assert.equal(rotated.status, 201);
  assert.equal((await use(rotated.body.api_key)).status, 200);
});

test('bad input is a 400 and writes nothing', async (t) => {
  const { admin, catalyst } = await start(t);
  const good = { name: 'shop', scopes: ['quotes:read'], limit: 5, window_seconds: 60 };
  for (const body of ['nope', '[]', {}, { ...good, name: "x'; DROP" }, { ...good, name: '' }, { ...good, scopes: [] },
    { ...good, scopes: ['quotes read'] }, { ...good, scopes: 'quotes:read' }, { ...good, limit: 0 }, { ...good, limit: '5' },
    { ...good, limit: 1.5 }, { ...good, window_seconds: 86401 }, { ...good, expires_in_seconds: -1 }, { ...good, key_hash: 'x' }]) {
    assert.equal((await admin('POST', '/admin/keys', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await admin('POST', '/admin/keys', 'x'.repeat(20_000))).status, 413);
  assert.equal((await admin('GET', '/admin/keys?page=0')).status, 400);
  assert.equal((await admin('POST', '/admin/keys/0123456789abcdef/rotate', { grace_seconds: 1e9 })).status, 400);
  assert.equal((await admin('DELETE', '/admin/keys')).status, 404);
  assert.equal(catalyst.requests.length, 0);
});

test('Catalyst down: 503, the request is not let through', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create();
  catalyst.intercept = (r) => (isUpdate('RateWindows')(r) ? 'refuse' : undefined);
  assert.equal((await use(apiKey)).status, 503);
});

test('the list has pages', async (t) => {
  const { create, admin, catalyst } = await start(t);
  await create();
  const [first] = catalyst.tables.ApiKeys.rows;
  for (let i = 1; i < 130; i++) catalyst.tables.ApiKeys.rows.push({ ...first, ROWID: String(1000 + i), key_id: String(i).padStart(16, '0') });
  assert.equal((await admin('GET', '/admin/keys')).body.keys.length, 100);
  const second = (await admin('GET', '/admin/keys?page=2')).body.keys;
  assert.equal(second.length, 30);
  assert.equal(second[0].id, '100'.padStart(16, '0')); // no key is on both pages
});

test('a failing init does not write request headers to the log', async (t) => {
  const { call } = await start(t);
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  const response = await call('GET', '/admin/keys', undefined, {
    'x-admin-key': ADMIN, 'x-zc-admin-cred-type': 'unknown', 'x-zc-user-cred-token': 'very-secret',
  });
  assert.equal(response.status, 503);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('very-secret') && !lines[0].includes(ADMIN));
});
