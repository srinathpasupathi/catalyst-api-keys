'use strict';
function httpError(status, message, headers = {}) {
  return Object.assign(new Error(message), { status, headers });
}
module.exports = { httpError };
