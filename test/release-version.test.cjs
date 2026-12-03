'use strict';
// Release 4.7.0: every place that identifies the Shotcaller release reports the same version, which comes from
// package.json alone. The runtime schema version (runtime.json "version": 1) is a storage format, not the release.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

test('release metadata: package.json, package-lock.json, Dockerfile label and compose image tag carry one version', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'a plain release version');
  assert.equal(lock.version, pkg.version, 'package-lock.json version');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock.json root package version');
  const docker = read('Dockerfile');
  assert.equal((docker.match(/org\.opencontainers\.image\.version="([^"]+)"/) || [])[1], pkg.version, 'Dockerfile OCI version label');
  assert.equal((docker.match(/org\.opencontainers\.image\.title="([^"]+)"/) || [])[1], 'shotcaller');
  assert.equal((read('docker-compose.yml').match(/^\s*image:\s*(shotcaller:\S+)/m) || [])[1], `shotcaller:${pkg.version}`);
});

test('the startup message reports package.json version; no hard-coded release version in the sources', () => {
  assert.match(read('src/index.js'), /console\.log\(`Shotcaller \$\{require\("\.\.\/package\.json"\)\.version\} online as /);
  const version = new RegExp(pkg.version.replace(/\./g, '\\.'));
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js'))) assert.doesNotMatch(read('src/' + f), version, `src/${f}`);
  for (const f of ['scripts/check-upgrade.js', 'scripts/migrate-forward.cjs']) assert.doesNotMatch(read(f), version, f);
  assert.match(read('README.md'), new RegExp(`^# Shotcaller ${pkg.version.replace(/\./g, '\\.')}$`, 'm'), 'README title');
});

test('the runtime storage schema is independent of the release version', () => {
  const { classify } = require('../src/runtime-state');
  assert.equal(classify({ version: 1, sessions: {}, bridge: {} }).kind, 'current');
});
