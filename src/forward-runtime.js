'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { classify, writeAtomic, syncDirectory, CURRENT_VERSION } = require('./runtime-state');

function locations(dataDir) {
  const directory = path.join(dataDir, 'runtime-forward');
  return {
    directory,
    fence: path.join(dataDir, 'runtime.json'),
    state: path.join(directory, 'runtime.json'),
    original: path.join(directory, 'before-migration.json'),
    journal: path.join(directory, 'migration.json')
  };
}

function entry(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

const digest = raw => createHash('sha256').update(raw).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function validateState(file) {
  if (!entry(file)?.isFile()) throw Error('Forward runtime state is missing.');
  let result;
  let state;
  try { state = readJson(file); } catch {
    throw Error('Forward runtime state is not valid JSON. Restore a verified compatible backup before startup.');
  }
  const map = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!map(state?.sessions) || !map(state.bridge)) throw Error('Forward runtime state failed validation.');
  result = classify(state, Date.now, { quarantine: true });
  // Individually invalid sessions are quarantined by the loader (other guilds keep working). Structural
  // damage, invalid Bridge settings or an invalid quarantine still refuse startup.
  const quarantinedOnly = result.kind === 'repaired' && result.repairs.bridge === 0 && result.repairs.quarantine === 0 &&
    result.repairs.sessions > 0 && Object.keys(state.sessions).every(guild => /^\d{15,25}$/.test(guild));
  if (result.kind !== 'current' && !quarantinedOnly) {
    throw Error('Forward runtime state failed validation. Restore a verified compatible backup before startup.');
  }
}

function validatedJournal(files) {
  const journal = readJson(files.journal);
  if (journal.format !== 1 || !['prepared', 'complete'].includes(journal.phase) ||
      !(journal.originalHash === null || /^[0-9a-f]{64}$/.test(journal.originalHash))) {
    throw Error('Invalid forward runtime migration journal.');
  }
  if (journal.originalHash !== null &&
      (!entry(files.original)?.isFile() || digest(fs.readFileSync(files.original)) !== journal.originalHash)) {
    throw Error('Original runtime backup is missing or its checksum differs.');
  }
  validateState(files.state);
  return journal;
}

function forwardRuntimeFile(dataDir) {
  const files = locations(dataDir);
  if (!entry(files.directory)?.isDirectory() || !entry(files.fence)?.isDirectory() || !entry(files.journal)?.isFile()) {
    throw Error('Forward runtime migration is incomplete. With Shotcaller stopped, run scripts/migrate-forward.cjs.');
  }
  if (validatedJournal(files).phase !== 'complete') throw Error('Forward runtime migration is incomplete.');
  return files.state;
}

function preserveOriginal(file, raw) {
  if (entry(file)) {
    if (!entry(file).isFile() || !fs.readFileSync(file).equals(raw)) throw Error('The staged original runtime differs.');
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(handle, raw); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    fs.linkSync(temporary, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// Run with all writers stopped and an operator backup already verified.
// onStep is an interruption seam for offline migration tests.
function migrateForward(dataDir, { onStep = () => {} } = {}) {
  const files = locations(dataDir);
  fs.mkdirSync(files.directory, { recursive: true, mode: 0o700 });
  if (!entry(files.directory)?.isDirectory()) throw Error('Invalid forward runtime directory.');
  let journal;
  if (entry(files.journal)) {
    journal = validatedJournal(files);
    if (journal.phase === 'complete') {
      forwardRuntimeFile(dataDir);
      return 'already-complete';
    }
  } else {
    const legacy = entry(files.fence);
    if (legacy && !legacy.isFile()) throw Error('Legacy runtime path is not a regular file.');
    if (!legacy && (entry(files.state) || entry(files.original))) {
      throw Error('Forward data exists without a migration journal or legacy source. Verify the backup before proceeding.');
    }
    const raw = legacy ? fs.readFileSync(files.fence) : null;
    let result;
    try {
      result = classify(raw ? JSON.parse(raw.toString('utf8')) : { version: CURRENT_VERSION, sessions: {}, bridge: {} });
    } catch {
      throw Error('Legacy runtime is not valid JSON. Restore or repair it before migration.');
    }
    if (!['current', 'legacy'].includes(result.kind)) throw Error('Legacy runtime is invalid. Restore or repair it before migration.');
    if (raw) preserveOriginal(files.original, raw);
    if (entry(files.state)) {
      if (!entry(files.state).isFile()) throw Error('Invalid staged forward state path.');
      const staged = readJson(files.state);
      // Legacy v0 records include a capture timestamp. Ignore that timestamp
      // only when comparing an interrupted pre-journal write with its source.
      if (result.kind === 'legacy' && staged.legacy) result.state.legacy.migratedAt = staged.legacy.migratedAt;
      if (JSON.stringify(staged) !== JSON.stringify(result.state)) {
        throw Error('The staged forward data differs from the original runtime. Keep both versions stopped and review the backup.');
      }
    } else writeAtomic(files.state, result.state);
    validateState(files.state);
    journal = { format: 1, phase: 'prepared', originalHash: raw && digest(raw) };
    writeAtomic(files.journal, journal);
  }
  onStep('prepared');

  const legacy = entry(files.fence);
  if (legacy?.isFile()) {
    if (!journal.originalHash || digest(fs.readFileSync(files.fence)) !== journal.originalHash) {
      throw Error('Legacy runtime changed after migration was staged. Keep both versions stopped and review the backup.');
    }
    fs.unlinkSync(files.fence);
    syncDirectory(dataDir);
  } else if (legacy && !legacy.isDirectory()) {
    throw Error('Legacy runtime path cannot serve as a startup guard.');
  }
  onStep('before-fence');
  if (!entry(files.fence)) fs.mkdirSync(files.fence, { mode: 0o700 });
  syncDirectory(dataDir);
  onStep('fenced');
  writeAtomic(files.journal, { ...journal, phase: 'complete' });
  forwardRuntimeFile(dataDir);
  return 'migrated';
}

module.exports = { migrateForward, forwardRuntimeFile };
