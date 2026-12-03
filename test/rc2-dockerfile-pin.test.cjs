'use strict';
// RC2 (owner decision O20a, 2026-12-01): the Shotcaller base image is pinned to the exact Node 22 version tag through a
// build ARG; the digest is supplied at build time (never hard-coded). Static check only; no Docker.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');

test('O20a: Dockerfile pins node:22.23.4-bookworm-slim through ARG NODE_IMAGE; build steps unchanged', () => {
  const d = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.deepEqual(d.match(/^FROM .*$/gm), ['FROM ${NODE_IMAGE}']);
  const arg = d.match(/^ARG NODE_IMAGE=(\S+)$/m);
  assert.ok(arg && d.indexOf(arg[0]) < d.indexOf('FROM ${NODE_IMAGE}'), 'ARG NODE_IMAGE declared before FROM');
  assert.equal(arg[1], 'node:22.23.4-bookworm-slim');
  assert.doesNotMatch(d, /node:22-bookworm-slim\b/, 'floating tag removed');
  assert.doesNotMatch(d, /sha256:[0-9a-f]/, 'no digest hard-coded');
  assert.match(d, /RUN npm ci --omit=dev/);
  assert.match(d, /CMD \["node", "src\/index\.js"\]/);
});
