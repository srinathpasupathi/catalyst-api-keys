'use strict';
// Sends many requests at once to your deployed demo and counts the answers.
//   npm run burst -- FUNCTION_URL 40        (API key in the environment variable API_KEY)
// Use a key with a long window, for example window_seconds 86400, so the burst stays in one window.
const [url, count = '40'] = process.argv.slice(2);
const apiKey = process.env.API_KEY;
if (!url || !apiKey || !/^\d{1,3}$/.test(count)) {
  console.error('Usage: API_KEY=cak_... npm run burst -- FUNCTION_URL [requests, at most 999]');
  process.exit(1);
}

(async () => {
  const statuses = await Promise.all(Array.from({ length: Number(count) }, async () => {
    try {
      const response = await fetch(`${url.replace(/\/+$/, '')}/quotes`, { headers: { 'x-api-key': apiKey } });
      await response.arrayBuffer();
      // Catalyst itself can also answer 429 when too many run at once. Only ours has this header.
      return response.status === 429 && !response.headers.has('x-ratelimit-limit') ? '429 (not from the limiter)' : String(response.status);
    } catch (err) {
      return `no answer (${err.cause?.code || err.message})`;
    }
  }));
  console.log(statuses.reduce((sum, s) => ({ ...sum, [s]: (sum[s] || 0) + 1 }), {}));
})();
