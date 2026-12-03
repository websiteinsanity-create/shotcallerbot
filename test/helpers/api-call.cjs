'use strict';
// Drives the real src/api.js handler with an in-memory request/response pair.
const { EventEmitter } = require('node:events');
function makeCaller(handleApi, key) {
  return async function call(sessions, client, url, body, headers = {}) {
    const req = new EventEmitter();
    req.headers = { authorization: 'Bearer ' + key, ...headers };
    req.method = body === undefined ? 'GET' : 'POST';
    req.url = url;
    const reply = { headers: {} };
    const pending = handleApi(req, {
      setHeader(name, value) { reply.headers[name.toLowerCase()] = value; },
      writeHead: status => { reply.status = status; },
      end: json => { reply.body = json ? JSON.parse(json) : undefined; }
    }, sessions, client);
    if (body !== undefined) { req.emit('data', JSON.stringify(body)); req.emit('end'); }
    await pending;
    return reply;
  };
}
module.exports = { makeCaller };
