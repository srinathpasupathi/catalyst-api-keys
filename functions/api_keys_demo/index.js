'use strict';
// A demo API behind the api-keys module: two routes for key holders, five for the admin.
const crypto = require('node:crypto');
const { openApiKeys, httpError, sha256 } = require('./api-keys');

const MAX_BODY_BYTES = 16 * 1024;
const PAGE_SIZE = 100;

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const open = () => openApiKeys(req, { limiter: process.env.LIMITER || 'datastore' });

    if (path === '/quotes') {
      const scope = { GET: 'quotes:read', POST: 'quotes:write' }[req.method];
      if (!scope) throw httpError(405, 'Use GET or POST');
      const { key, headers } = await (await open()).check(req.headers['x-api-key'], scope);
      // Your own API goes here.
      const body = req.method === 'GET'
        ? { quotes: ['Measure twice, cut once.'], caller: key.name }
        : { accepted: true, caller: key.name };
      return reply(res, 200, body, headers);
    }

    if (!path.startsWith('/admin/')) throw httpError(404, 'No such route');
    requireAdmin(req.headers['x-admin-key']);
    const [, , resource, id, action, ...rest] = path.split('/');
    const route = rest.length ? '' : `${req.method} ${resource}${id === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}`;

    switch (route) {
      case 'POST keys': {
        const body = await readJson(req);
        return reply(res, 201, await (await open()).create(body));
      }
      case 'GET keys': {
        const page = url.searchParams.get('page') || '1';
        if (!/^[1-9]\d{0,5}$/.test(page)) throw httpError(400, 'page must be a positive whole number');
        return reply(res, 200, { page: Number(page), page_size: PAGE_SIZE, keys: await (await open()).list(Number(page), PAGE_SIZE) });
      }
      case 'POST keys/:id/rotate': {
        const body = await readJson(req, {});
        return reply(res, 201, await (await open()).rotate(id, body));
      }
      case 'POST keys/:id/revoke':
        return reply(res, 200, { key: await (await open()).revoke(id) });
      case 'POST cleanup':
        return reply(res, 200, await (await open()).cleanup());
      default:
        throw httpError(404, 'No such route');
    }
  } catch (err) {
    if (err && err.status) return reply(res, err.status, { error: err.message }, err.headers);
    // If the count cannot be checked, the request is refused, not let through.
    // Log these two fields only: an SDK error can carry request headers, with tokens in them.
    console.error(`api_keys_demo failed: ${err?.code || ''} ${err?.message || 'no message'}`);
    return reply(res, 503, { error: 'Cannot check this request right now' });
  }
};

function requireAdmin(given) {
  const expected = process.env.ADMIN_KEY_HASH || '';
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('ADMIN_KEY_HASH is not set to a SHA-256 hash, so all admin routes are closed');
  const ok = typeof given === 'string' && given !== ''
    && crypto.timingSafeEqual(Buffer.from(sha256(given), 'hex'), Buffer.from(expected, 'hex'));
  if (!ok) throw httpError(401, 'Wrong or missing admin key');
}

async function readJson(req, whenEmpty) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw httpError(413, 'Body is too large');
  if (size === 0 && whenEmpty !== undefined) return whenEmpty;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Body is not valid JSON');
  }
}

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
