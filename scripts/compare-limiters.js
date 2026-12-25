'use strict';
// Runs both limiters against the fake Catalyst from the tests and prints how many requests got in.
// The fake adds a random delay to each call. This shows the race. It does not measure Catalyst.
const { startService } = require('../test/helpers');

const LIMIT = 20;
const REQUESTS = 100;

(async () => {
  console.log(`limit ${LIMIT}, ${REQUESTS} requests\n\nlimiter    at a time  let in`);
  for (const limiter of ['datastore', 'cache']) {
    for (const parallel of [1, 5, 25]) {
      const { create, use, catalyst, stop } = await startService({ limiter });
      const { apiKey } = await create({ limit: LIMIT });
      catalyst.intercept = () => new Promise((resolve) => setTimeout(resolve, 1 + Math.random() * 5));
      let left = REQUESTS;
      let allowed = 0;
      await Promise.all(Array.from({ length: parallel }, async () => {
        while (left-- > 0) if ((await use(apiKey)).status === 200) allowed++;
      }));
      console.log(`${limiter.padEnd(9)}  ${String(parallel).padStart(9)}  ${String(allowed).padStart(6)}`);
      await stop();
    }
  }
})();
