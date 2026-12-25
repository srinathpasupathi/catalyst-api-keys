'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { FakeCatalyst } = require('./fake-catalyst');

const ADMIN = 'admin-key-for-tests';

function newFakeCatalyst(notUnique) {
  const catalyst = new FakeCatalyst({
    ApiKeys: {
      unique: ['key_id', 'rotated_from'],
      columns: ['key_id', 'family_id', 'key_hash', 'key_name', 'scopes', 'limit_count', 'window_seconds', 'created_at', 'expires_at', 'revoked_at', 'rotated_to', 'rotated_from'],
    },
    RateWindows: { unique: ['window_key'], columns: ['window_key', 'hits', 'window_end'] },
  });
  for (const table of Object.values(catalyst.tables)) table.unique = table.unique.filter((c) => c !== notUnique);
  return catalyst;
}

let warm = false; // the function checks its tables once per process, before the first key

// Starts the fake Catalyst and the real function behind a real HTTP server.
async function startService({ limiter = 'datastore', notUnique } = {}) {
  const catalyst = newFakeCatalyst(notUnique);
  await catalyst.start();
  process.env.ADMIN_KEY_HASH = crypto.createHash('sha256').update(ADMIN).digest('hex');
  process.env.LIMITER = limiter;
  const server = http.createServer(require('../functions/api_keys_demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  async function call(method, path, body, headers = {}) {
    const response = await fetch(url + path, {
      method,
      headers: { ...FakeCatalyst.headers, ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const admin = (method, path, body) => call(method, path, body, { 'x-admin-key': ADMIN });
  const use = (apiKey, method = 'GET') => call(method, '/quotes', undefined, { 'x-api-key': apiKey });
  const create = async (over = {}) => {
    const created = await admin('POST', '/admin/keys', { name: 'shop', scopes: ['quotes:read'], limit: 5, window_seconds: 86400, ...over });
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    return { apiKey: created.body.api_key, id: created.body.key.id, key: created.body.key };
  };
  async function stop() {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await catalyst.stop();
  }
  if (!warm && !notUnique) {
    process.env.LIMITER = 'datastore';
    await create();
    process.env.LIMITER = limiter;
    catalyst.tables.ApiKeys.rows.length = 0;
    catalyst.requests.length = 0;
    warm = true;
  }
  return { catalyst, call, admin, use, create, stop };
}

// Holds requests that match until `count` of them have arrived, then lets them all go.
function gate(count, matches) {
  let arrived = 0;
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return (request) => {
    if (arrived >= count || !matches(request)) return undefined;
    if (++arrived === count) open();
    return opened;
  };
}

module.exports = { startService, gate, ADMIN };
