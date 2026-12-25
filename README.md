# API keys and rate limits on Catalyst by Zoho

API key management and per-key rate limits for a Node.js API on [Catalyst by Zoho](https://catalyst.zoho.com/): create, list, rotate and revoke keys, give them scopes, and limit how often each one may call.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

## What is in it

- **A module** you can copy into your own function: `functions/api_keys_demo/api-keys/`.
- **A demo API** around it, in one Advanced I/O function: `/quotes` for key holders, `/admin/...` for you.
- **Two rate limiters**, one on Data Store and one on Cache. Only the first keeps to the limit when requests come in at the same time. [The comparison](#which-limiter-is-accurate) is below.

```text
request with x-api-key
  -> look up the key by id in Data Store (table ApiKeys), compare the SHA-256 hash
  -> revoked or expired?  401
  -> scope missing?       403
  -> count the request (table RateWindows, or Cache)
  -> limit reached?       429 with Retry-After
  -> your code
```

## Quickest way

Clone the repo, open it in a coding agent, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need Node.js 22 or later, a Catalyst project, and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. Install the packages and run the tests.

   ```bash
   npm run setup
   npm test
   ```

2. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```bash
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

3. In the console, open **CloudScale > Data Store** and create two tables. Names are case-sensitive.

   `ApiKeys`

   | Column | Type | Settings |
   |---|---|---|
   | `key_id` | Var Char, 16 | **IsUnique**, IsMandatory |
   | `family_id` | Var Char, 16 | IsMandatory |
   | `key_hash` | Var Char, 64 | IsMandatory |
   | `key_name` | Var Char, 100 | IsMandatory |
   | `scopes` | Var Char, 255 | IsMandatory |
   | `limit_count` | Int | IsMandatory |
   | `window_seconds` | Int | IsMandatory |
   | `created_at` | BigInt | IsMandatory |
   | `expires_at` | BigInt | IsMandatory, 0 means never |
   | `revoked_at` | BigInt | IsMandatory, 0 means not revoked |
   | `rotated_to` | Var Char, 16 | IsMandatory, `none` or a key id |
   | `rotated_from` | Var Char, 20 | **IsUnique**, IsMandatory |

   `RateWindows`

   | Column | Type | Settings |
   |---|---|---|
   | `window_key` | Var Char, 50 | **IsUnique**, IsMandatory |
   | `hits` | Int | IsMandatory |
   | `window_end` | BigInt | IsMandatory |

   **Do not skip IsUnique.** Keep `window_key` unique: the counter depends on it. The function checks all three unique columns before it creates its first key, and refuses with a message that names the missing one. [IsUnique cannot be changed after the column exists](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/). Remove all permissions of the App User role on both tables: the function uses admin scope and nobody else needs them.

4. Create an admin key. Put the **hash** into the config file and keep the key somewhere safe. Git ignores the config file.

   ```bash
   npm run new-admin-key
   cp functions/api_keys_demo/catalyst-config.example.json functions/api_keys_demo/catalyst-config.json
   ```

5. Deploy, and note the function URL it prints. If it stops with "socket hang up", run it again.

   ```bash
   catalyst deploy --only functions:api_keys_demo
   ```

| Variable | Meaning |
|---|---|
| `ADMIN_KEY_HASH` | SHA-256 of the admin key, 64 lower case hex characters. Missing or malformed: every admin route answers 503, and the log says why |
| `LIMITER` | `datastore` (default) or `cache` |

## The API

Set `URL` to your function URL without a slash at the end, and `ADMIN` to the admin key.

```bash
# Create a key: 100 requests per minute. The answer holds api_key. It is shown only this once.
curl -X POST "$URL/admin/keys" -H "x-admin-key: $ADMIN" -H "content-type: application/json" \
  -d '{"name":"shop","scopes":["quotes:read"],"limit":100,"window_seconds":60}'

# Use it
curl -i "$URL/quotes" -H "x-api-key: $API_KEY"

# List keys, 100 per page. No secrets and no hashes in here.
curl "$URL/admin/keys?page=1" -H "x-admin-key: $ADMIN"

# Replace a key. The old one keeps working for an hour. Without grace_seconds it stops at once.
curl -X POST "$URL/admin/keys/$KEY_ID/rotate" -H "x-admin-key: $ADMIN" \
  -H "content-type: application/json" -d '{"grace_seconds":3600}'

# Stop a key
curl -X POST "$URL/admin/keys/$KEY_ID/revoke" -H "x-admin-key: $ADMIN"

# Delete counters of windows that have ended, at most 1,000 per call. "more": true means call again.
curl -X POST "$URL/admin/cleanup" -H "x-admin-key: $ADMIN"
```

| Field | Rule |
|---|---|
| `limit` | 1 to 1,000,000 requests per window |
| `window_seconds` | 1 to 86,400 |
| `scopes` | words like `quotes:read`, 255 characters together |
| `expires_in_seconds` | optional, up to 10 years |
| `grace_seconds` | optional when rotating, up to 7 days |

These limits are this repo's own choices. Answers from `/quotes` that passed the limiter, and its 429s, carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (epoch seconds). A 429 also has `Retry-After`.

### In your own function

Copy the `api-keys` folder and add the three `@zcatalyst` packages from `functions/api_keys_demo/package.json`.

```js
const { openApiKeys } = require('./api-keys');

module.exports = async (req, res) => {
  try {
    const keys = await openApiKeys(req);
    const { key, headers } = await keys.check(req.headers['x-api-key'], 'orders:read');
    // your code, and send `headers` with the answer
  } catch (err) {
    // err.status is 401, 403 or 429, with err.headers. No status means something broke: answer 503.
  }
};
```

## Which limiter is accurate

Both count in fixed windows: one counter per key and window. They differ in how they add one.

**Data Store** counts first and decides on the number that comes back:

```sql
UPDATE RateWindows SET hits = hits + 1 WHERE window_key = '...' AND hits < 100
```

Each request gets its own new value of `hits`. Up to 100 it may go on, above that it gets a 429. The first request of a window inserts the row. The unique column lets only one insert succeed, and the others add to that row.

**Do not rely on the `WHERE` alone.** A conditional UPDATE is not a lock. The condition is still there because it saves writes once the window is full, but it does not decide. The returned number does. Keep `window_key` unique: the counter depends on it.

**Cache** has no increment in the SDK. The limiter has to read the number, add one and write it back. Two requests that read `7` both write `8`, and one of them is never counted.

| | Data Store (default) | Cache |
|---|---|---|
| One request at a time | exact | exact |
| Many at the same time | stays within the limit | **goes over the limit**, with no fixed bound: more parallel requests, more slip through |
| When the SDK sends a write again | one request can use up to 3 places, so it refuses **too early** | usually writes the same number again. A late repeat can also undo newer counts, which lets more through |
| When the storage is down | 503, refused | 503, refused |
| When a counter is lost | it is a table row, it stays until you clean up | the count starts again at 0 |
| Calls to count an allowed request | 1 write (first in a window: 1 write, 1 read, 1 insert) | 1 read, 1 write |
| Left behind | one row per active key and window, needs cleanup | expires by itself |

About sending again: `@zcatalyst/transport` 1.1.0 repeats a request up to 2 times after a socket error, and it does that for writes too. If Catalyst had already counted the first try, that request is counted again. If the first try took the last place, the repeat finds the window full, and the caller gets a 429 for a request that was counted. Both mistakes are on the strict side. **So the Data Store counter is an upper guard, not an exact count: do not bill from it.**

`npm run compare` shows the race on your machine. It runs both limiters against the fake Catalyst from the tests, with random delays. One run gave this:

```text
limit 20, 100 requests

limiter    at a time  let in
datastore          1      20
datastore          5      20
datastore         25      20
cache              1      20
cache              5      51
cache             25     100
```

The cache numbers change from run to run. This shows the logic, not the speed or behaviour of the live service.

That was the logic. This is the real service, measured on 25 December 2026 in the Development environment, with a new key for each run. Details are in [RESULTS.md](RESULTS.md).

| Limiter | Limit | Sent | Let in |
|---|---|---|---|
| Data Store | 5 | 40 at once, 9 runs | 5 in every run |
| Data Store | 10 | 14 at once, twice, 5 runs | 10 in every run |
| Cache | 5 | 40 at once, 5 runs | 8 to 11 |
| Cache | 5 | 14 at once, three times, 3 runs | 27 to 34 |

These are observations, not a documented guarantee. In the runs with 40, Catalyst itself refused about 25 requests before they reached the function, see [below](#things-that-can-catch-you-out). `npm run burst` counts those separately. To check your own deployment, use a key whose window is a day:

```bash
API_KEY=cak_... npm run burst -- "$URL" 40
```

**So which one?** Use Data Store when the limit protects something: money, a paid API behind you, a contract. Use Cache only as a rough brake, where going over does no harm.

## Things that can catch you out

- **Fixed windows allow a double burst.** With 100 per minute, a caller can send 100 at the end of one minute and 100 at the start of the next. If that matters, set the limit to half.
- **Install with Node 22 or later.** On Node 20, a plain `npm install @zcatalyst/auth` silently gives you 0.0.4 instead of 1.0.1. This repo pins exact versions.
- **Calls with wrong keys are not limited.** There is no key to count them on, and each well-formed one costs a Data Store read. [API Gateway throttling](https://docs.catalyst.zoho.com/en/cloud-scale/help/api-gateway/key-concepts/) can limit by IP address in front of the function.
- **Every check reads Data Store.** That is on purpose: a revoked key is refused by the next check. A cached key would keep working until the cache expires.
- **Catalyst can answer 429 too**, before your function runs, with the code `TOO_MANY_REQUESTS`. In the tests, about 15 of 40 parallel requests got through to the function. A 429 from this limiter always has `X-RateLimit-Limit`, one from Catalyst does not. Clients should wait and retry both.
- **A new admin key does not lock out the old one at once.** After a deploy, running instances still answered with the old settings for 4.5 seconds in one measurement. A deploy also replaces all environment variables of the function with the ones in `catalyst-config.json`.
- **Rotating does not reset the count.** Old and new key share one limit. Revoking the old key does not revoke the new one, so if a key leaked, look at `rotated_to` as well.
- **An error during rotate can leave a key you never saw.** Rotate the old key again: the 409 names the new key. Rotate that one by its id and you get a fresh secret. Then revoke the old key, because it may still be active.
- **Rows pile up.** A key that is used all day with a 60 second window leaves 1,440 rows a day. Call `/admin/cleanup` from a scheduler.
- **`hits` in the table is not capped at the limit.** Use it to decide, not as a report.
- **`X-RateLimit-Remaining` is a hint.** Other requests may already have used those places when your caller reads it.
- **One admin key, no names.** The demo cannot tell you which person created a key.

## When not to use this

- Your callers are people who sign in. Use [Catalyst Authentication](https://docs.catalyst.zoho.com/en/cloud-scale/help/authentication/introduction/).
- You only need one limit for a whole API, or one per IP address. [API Gateway](https://docs.catalyst.zoho.com/en/cloud-scale/help/api-gateway/key-concepts/) does that without code.
- One key needs a very high request rate. All its requests update the same row, and where that stops working has not been measured.

## Status

Tested on 25 December 2026.

- **Live, in the Development environment** (India data centre, stack `node24`): create, use, list, rotate with and without grace, revoke, cleanup, wrong keys and bad input, a missing admin hash, and both limiters under parallel load. In 10 of 10 tries, 5 parallel requests sent right after a revoke were all refused. Of 10 parallel rotations of one key, one succeeded, in 5 of 5 runs. The numbers are in [RESULTS.md](RESULTS.md).
- **Only locally**, with 35 automated tests on Node.js 24: lost connections and repeated writes, a missing unique column, Catalyst being down, and the change of window. The tests run the real `@zcatalyst` packages over HTTP against a small fake of the Catalyst API (`test/fake-catalyst.js`).
- **Not tested:** Production, other data centres, very high request rates on one key, and API Gateway in front.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-feature-flags](https://github.com/srinathpasupathi/catalyst-feature-flags): switch features on for some users without a deployment
- [catalyst-url-shortener](https://github.com/srinathpasupathi/catalyst-url-shortener): make short links and count clicks
- [catalyst-audit-log](https://github.com/srinathpasupathi/catalyst-audit-log): record who did what, and notice later changes
- [catalyst-calendar-feed](https://github.com/srinathpasupathi/catalyst-calendar-feed): publish events that people subscribe to in their calendar

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
