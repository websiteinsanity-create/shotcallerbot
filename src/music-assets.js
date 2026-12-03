'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FRAME_BYTES = 3840;
const BYTES_PER_SECOND = 192000;
const DISCORD_ID = /^\d{15,25}$/;
const WAVE_BASENAME = /^[a-z0-9][a-z0-9_-]{0,63}\.wav$/i;

function integerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function parseFeature(name, value, maxDuration) {
  if (value == null || value.enabled === false) return null;
  if (value.enabled !== true ||
      typeof value.channelId !== 'string' || !DISCORD_ID.test(value.channelId) ||
      typeof value.file !== 'string' || !WAVE_BASENAME.test(value.file) ||
      !Number.isFinite(value.volume) || value.volume < 0 || value.volume > 1 ||
      !integerInRange(value.maxSeconds, 1, maxDuration)) {
    throw Error(`Invalid ${name} music configuration.`);
  }
  return {
    channelId: value.channelId,
    file: value.file,
    volume: value.volume,
    maxSeconds: value.maxSeconds,
  };
}

function parseMusicConfig(value = {}) {
  const waitingRoom = parseFeature('waiting-room', value.waitingRoom, 120);
  const input = value.entrance;
  let entrance = null;
  if(input?.enabled === true){
    const volume = input.volume ?? 0.5, maxSeconds = input.maxSeconds ?? 10;
    const cooldownMs = input.clips===undefined?input.cooldownMs:input.cooldownMs ?? 60000;
    if(!integerInRange(cooldownMs, input.clips===undefined?1000:0, 600000))throw Error('Invalid entrance cooldown.');
    const clips = input.clips ?? Object.fromEntries((Array.isArray(input.callerIds)?input.callerIds:[]).map(id=>[id,input.file]));
    if(!clips || typeof clips !== 'object' || Array.isArray(clips))throw Error('Choose an individual entrance clip.');
    const entries = Object.entries(clips);
    if(!entries.length || entries.length>100 || entries.some(([id,file])=>!DISCORD_ID.test(id) || typeof file!=='string' || !WAVE_BASENAME.test(file))){
      throw Error('Invalid entrance music configuration. Explicit authorized caller IDs and clip files are required.');
    }
    if(input.onResume!==undefined && typeof input.onResume!=='boolean')throw Error('Invalid Resume trigger.');
    entrance = parseFeature('entrance', {...input,file:entries[0][1],volume,maxSeconds}, 15);
    entrance.clips = new Map(entries);
    entrance.callerIds = new Set(entrance.clips.keys());
    entrance.cooldownMs = cooldownMs;
    entrance.onResume = input.onResume ?? true;
  }
  if (!waitingRoom && !entrance) return { waitingRoom, entrance };
  if (typeof value.assetRoot !== 'string' || !path.isAbsolute(value.assetRoot) ||
      value.assetRoot.startsWith('\\\\') || value.assetRoot.startsWith('//')) {
    throw Error('Music requires an absolute local asset directory.');
  }
  return { assetRoot: value.assetRoot, waitingRoom, entrance };
}

function pcmFromWave(wave, maxSeconds) {
  if (wave.length < 44 || wave.toString('ascii', 0, 4) !== 'RIFF' ||
      wave.toString('ascii', 8, 12) !== 'WAVE' || wave.readUInt32LE(4) + 8 !== wave.length) {
    throw Error('Invalid WAV container.');
  }
  let format = false;
  let pcm = null;
  let offset = 12;
  while (offset + 8 <= wave.length) {
    const type = wave.toString('ascii', offset, offset + 4);
    const length = wave.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    offset = end + (length % 2);
    if (offset > wave.length) throw Error('Invalid WAV chunk.');
    if (type === 'fmt ') {
      if (format || length < 16 || wave.readUInt16LE(start) !== 1 ||
          wave.readUInt16LE(start + 2) !== 2 || wave.readUInt32LE(start + 4) !== 48000 ||
          wave.readUInt32LE(start + 8) !== BYTES_PER_SECOND ||
          wave.readUInt16LE(start + 12) !== 4 || wave.readUInt16LE(start + 14) !== 16) {
        throw Error('Music requires 48 kHz stereo 16-bit PCM WAV.');
      }
      format = true;
    } else if (type === 'data') {
      if (pcm || !length || length % 4 || length > maxSeconds * BYTES_PER_SECOND) {
        throw Error('Music audio is empty, malformed, or exceeds its duration limit.');
      }
      pcm = wave.subarray(start, end);
    }
  }
  if (!format || !pcm || offset !== wave.length) throw Error('Invalid WAV format or data.');
  return pcm;
}

async function loadMusicAsset(root, { file, maxSeconds }, signal) {
  if (!WAVE_BASENAME.test(file)) throw Error('Music source must be a local WAV basename.');
  signal.throwIfAborted();
  const directory = await fs.promises.realpath(root);
  const filename = path.join(directory, file);
  const canonical = await fs.promises.realpath(filename);
  const listed = await fs.promises.lstat(filename);
  if (path.relative(directory, canonical) !== file || !listed.isFile()) {
    throw Error('Music source must be a regular file in the operator asset directory.');
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const handle = await fs.promises.open(filename, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== listed.dev || stat.ino !== listed.ino ||
        stat.size < 44 || stat.size > maxSeconds * BYTES_PER_SECOND + 65536) {
      throw Error('Music source exceeds the permitted file size or is invalid.');
    }
    const wave = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < wave.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(wave, offset, Math.min(65536, wave.length - offset), offset);
      if (!bytesRead) throw Error('Music source changed during loading.');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw Error('Music source changed during loading.');
    signal.throwIfAborted();
    return pcmFromWave(wave, maxSeconds);
  } finally {
    await handle.close();
  }
}

function musicFrames(pcm, volume) {
  let offset = 0;
  return () => {
    if (offset >= pcm.length) return null;
    if(volume===1 && offset+FRAME_BYTES<=pcm.length){
      const frame=pcm.subarray(offset,offset+FRAME_BYTES);
      offset+=FRAME_BYTES;
      return frame;
    }
    const frame = Buffer.alloc(FRAME_BYTES);
    const end = Math.min(offset + FRAME_BYTES, pcm.length);
    for (let i = 0; offset < end; i += 2, offset += 2) {
      frame.writeInt16LE(Math.round(pcm.readInt16LE(offset) * volume), i);
    }
    return frame;
  };
}

module.exports = { parseMusicConfig, loadMusicAsset, musicFrames, pcmFromWave };
