#!/usr/bin/env node
'use strict';

const { migrateForward, forwardRuntimeFile } = require('../src/forward-runtime');

const [mode, dataDir] = process.argv.slice(2);
try {
  if (!dataDir || process.argv.length !== 4 || !['--migrate-offline', '--verify'].includes(mode)) {
    throw Error('Usage: node scripts/migrate-forward.cjs --verify|--migrate-offline DATA_DIR');
  }
  if (mode === '--verify') {
    forwardRuntimeFile(dataDir);
    console.log('Validated forward runtime and startup guard.');
  } else {
    console.log(migrateForward(dataDir));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
