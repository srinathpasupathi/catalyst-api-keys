'use strict';
// Creates, lists, rotates, revokes and checks API keys. No Catalyst code here.
const crypto = require('node:crypto');
const { httpError } = require('./errors');

const KEY_ID = /^[0-9a-f]{16}$/;
const API_KEY = /^cak_([0-9a-f]{16})_[0-9a-f]{64}$/;
const SCOPE = /^[a-z][a-z0-9_-]{0,29}:[a-z][a-z0-9_-]{0,29}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,99}$/;
const MAX_GRACE_SECONDS = 7 * 24 * 3600;

const bad = (message) => httpError(400, message);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function wholeNumber(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw bad(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function fields(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad('Send a JSON object');
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw bad(`Unknown field "${extra.slice(0, 40)}"`);
  return body;
}

function keyId(value) {
  if (typeof value !== 'string' || !KEY_ID.test(value)) throw bad('A key id is 16 hex characters');
  return value;
}

function newSecret() {
  const id = crypto.randomBytes(8).toString('hex');
  const apiKey = `cak_${id}_${crypto.randomBytes(32).toString('hex')}`;
  // 256 random bits cannot be guessed, so a plain SHA-256 is enough. Passwords would need a slow hash.
  return { id, apiKey, hash: sha256(apiKey) };
}

function statusOf(row, now) {
  if (row.revokedAt > 0) return 'revoked';
  if (row.expiresAt > 0 && row.expiresAt <= now) return 'expired';
  return 'active';
}

function createKeys({ store, limiter, now = Date.now, log = console.error }) {
  // What an admin may see. The hash stays inside.
  const view = (row) => ({
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    limit: row.limit,
    window_seconds: row.windowSeconds,
    status: statusOf(row, now()),
    created_at: new Date(row.createdAt).toISOString(),
    expires_at: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    revoked_at: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
    rotated_to: row.rotatedTo,
  });

  async function existing(id) {
    const row = await store.getKey(keyId(id));
    if (!row) throw httpError(404, 'No such key');
    return row;
  }

  async function insert(settings) {
    const { id, apiKey, hash } = newSecret();
    // Rotated keys keep the family of the first key, and requests are counted per family.
    // Otherwise a rotation would hand out a second allowance.
    const row = { ...settings, id, hash, familyId: settings.familyId || id, createdAt: now(), revokedAt: 0, rotatedTo: null };
    if (!(await store.insertKey(row))) {
      // The SDK sent our insert twice, somebody else rotated the same key, or two random ids collided.
      const stored = await store.getKey(id);
      const successor = !stored && settings.rotatedFrom ? await store.getSuccessor(settings.rotatedFrom) : null;
      if (successor) throw httpError(409, `This key was already rotated to ${successor.id}`);
      if (!stored || stored.hash !== hash) throw httpError(503, 'Could not create the key, try again');
    }
    return { row, apiKey };
  }

  return {
    async create(body) {
      fields(body, ['name', 'scopes', 'limit', 'window_seconds', 'expires_in_seconds']);
      if (typeof body.name !== 'string' || !NAME.test(body.name)) {
        throw bad('name is 1 to 100 characters: letters, digits, spaces and . _ @ -');
      }
      if (!Array.isArray(body.scopes) || body.scopes.length < 1 || !body.scopes.every((s) => typeof s === 'string' && SCOPE.test(s))) {
        throw bad('scopes must be a list like ["quotes:read"]');
      }
      const scopes = [...new Set(body.scopes)];
      if (scopes.join(' ').length > 255) throw bad('scopes are too long together');
      const { row, apiKey } = await insert({
        name: body.name,
        scopes,
        limit: wholeNumber(body.limit, 1, 1_000_000, 'limit'),
        windowSeconds: wholeNumber(body.window_seconds, 1, 86_400, 'window_seconds'),
        expiresAt: body.expires_in_seconds === undefined ? 0
          : now() + 1000 * wholeNumber(body.expires_in_seconds, 1, 10 * 366 * 86_400, 'expires_in_seconds'),
      });
      return { api_key: apiKey, key: view(row) }; // the only time the key itself is available
    },

    async list(page, pageSize) {
      return (await store.listKeys((page - 1) * pageSize, pageSize)).map(view);
    },

    async rotate(id, body = {}) {
      fields(body, ['grace_seconds']);
      const grace = body.grace_seconds === undefined ? 0 : wholeNumber(body.grace_seconds, 0, MAX_GRACE_SECONDS, 'grace_seconds');
      const old = await existing(id);
      const at = now();
      if (old.rotatedTo) throw httpError(409, `This key was already rotated to ${old.rotatedTo}`);
      if (statusOf(old, at) !== 'active') throw httpError(409, 'Only an active key can be rotated');

      // New row first, then the switch. Only one rotation can insert a row for this key.
      // If we stop in between, nobody has seen the new key: see "An error during rotate" in the README.
      const { name, scopes, limit, windowSeconds, expiresAt, familyId } = old;
      const { row, apiKey } = await insert({ name, scopes, limit, windowSeconds, expiresAt, familyId, rotatedFrom: old.id });
      const graceEnd = at + grace * 1000;
      const oldExpiresAt = expiresAt ? Math.min(expiresAt, graceEnd) : graceEnd;
      if (!(await store.markRotated(old.id, row.id, oldExpiresAt))) {
        await store.markRevoked(row.id, now()).catch((err) => log(`Unused key ${row.id} was not revoked: ${err?.code || ''} ${err?.message || 'no message'}`));
        throw httpError(409, 'This key was revoked at the same time');
      }
      return { api_key: apiKey, key: view(row), old_key: view({ ...old, rotatedTo: row.id, expiresAt: oldExpiresAt }) };
    },

    // Safe to repeat. Does not touch the key it was rotated to: revoke that one too if it leaked.
    async revoke(id) {
      await store.markRevoked(keyId(id), now());
      return view(await existing(id));
    },

    // The part that runs on every API request. Throws 401, 403 or 429.
    async check(apiKey, scope) {
      const match = typeof apiKey === 'string' ? API_KEY.exec(apiKey) : null;
      // Read from Data Store every time, never from a cache, so a revoked key stops at the next request.
      const row = match && await store.getKey(match[1]);
      const same = row && crypto.timingSafeEqual(Buffer.from(sha256(apiKey), 'hex'), Buffer.from(row.hash, 'hex'));
      // One message for every reason, so a caller cannot probe which ids exist.
      if (!same || statusOf(row, now()) !== 'active') throw httpError(401, 'Wrong, expired or missing API key');
      if (!row.scopes.includes(scope)) throw httpError(403, `This key does not have the scope ${scope}`);

      const result = await limiter.hit(row.familyId, row.limit, row.windowSeconds);
      const headers = {
        'X-RateLimit-Limit': String(row.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': String(result.resetAt),
      };
      if (!result.allowed) {
        const wait = Math.max(1, Math.ceil(result.resetAt - now() / 1000));
        throw httpError(429, 'Rate limit reached', { ...headers, 'Retry-After': String(wait) });
      }
      return { key: view(row), headers };
    },
  };
}

module.exports = { createKeys, sha256 };
