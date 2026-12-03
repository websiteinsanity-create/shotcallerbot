'use strict';

const { performance } = require('node:perf_hooks');
const { parseMusicConfig, loadMusicAsset, musicFrames } = require('./music-assets');

// The session owns every target and supplies the live eligibility check. This
// controller owns only one optional clip and its cancellable asset read.
class SessionMusic {
  constructor({ config, getMixer, canPlay, cutOutput, onFailure, ducking, now = () => performance.now(), loadAsset = loadMusicAsset }) {
    this.config = config;
    this.getMixer = getMixer;
    this.canPlay = canPlay;
    this.cutOutput = cutOutput;
    this.onFailure = onFailure;
    this.ducking = ducking;
    this.now = now;
    this.loadAsset = loadAsset;
    this.targetOccupants = new Set();
    this.entranceNextAt = new Map();
    this.active = null;
  }

  startWaiting(targetChannelId, trigger = 'manual') {
    const waiting = this.config.waitingRoom;
    if (!waiting || waiting.channelId !== targetChannelId) return Promise.resolve(false);
    return this.start(waiting, undefined, undefined, {trigger});
  }

  stopWaiting() {
    if (!this.active || this.active.trigger!=='manual') return false;
    this.stop('manual-stop');
    return true;
  }

  reconcileOccupants(voiceStates) {
    const entrance = this.config.entrance;
    if (!entrance) return;
    this.targetOccupants.clear();
    for (const id of entrance.callerIds) {
      if (voiceStates.get(id)?.channelId === entrance.channelId) this.targetOccupants.add(id);
    }
  }

  onEntrance({ userId, fromChannelId, toChannelId, authorized, fresh, isCurrent }) {
    const entrance = this.config.entrance;
    if (!entrance || !entrance.callerIds.has(userId) || fromChannelId === toChannelId) return Promise.resolve(false);
    if (toChannelId !== entrance.channelId) {
      this.targetOccupants.delete(userId);
      if (this.active?.entrant === userId) this.stop('entrant-left');
      return Promise.resolve(false);
    }
    const alreadyPresent = this.targetOccupants.has(userId);
    this.targetOccupants.add(userId);
    if (alreadyPresent || fresh !== true || authorized !== true || typeof isCurrent !== 'function') {
      return Promise.resolve(false);
    }
    if (this.now() < (this.entranceNextAt.get(userId) ?? 0) || this.active) return Promise.resolve(false);
    return this.start({...entrance,file:entrance.clips?.get(userId) || entrance.file}, userId, isCurrent);
  }

  onResume({ userId, isCurrent }) {
    if(this.active?.trigger==='pause')this.stop('resume');
    const entrance=this.config.entrance;
    if(!entrance?.onResume || !entrance.callerIds.has(userId) || typeof isCurrent!=='function')return Promise.resolve(false);
    return this.start({...entrance,file:entrance.clips.get(userId)},userId,isCurrent);
  }

  onPaused() {
    if(this.active?.entrant)this.stop('pause');
  }

  onPriority(){
    this.onSharedPriority?.();
    if(!this.ducking){this.stop('callout');return;}
    this.active?.mixer?.flushOptionalForPriority?.();
  }

  async start(feature, entrant, isCurrent, {trigger=entrant?'entrance':'manual',load,finished,filter}={}) {
    if (this.active) return false;
    const { channelId } = feature;
    const allowed = () => this.canPlay(channelId,trigger) === true && (!isCurrent || isCurrent() === true);
    const operation = { abort: new AbortController(), cut: null, entrant, trigger };
    try {
      if (!allowed()) return false;
      this.active = operation;
      if (entrant) this.entranceNextAt.set(entrant,this.now() + feature.cooldownMs);
      const pcm = load?await load(operation.abort.signal):feature.load
        ?await feature.load(feature.file,operation.abort.signal)
        :await this.loadAsset(this.config.assetRoot, feature, operation.abort.signal);
      if (this.active !== operation || !allowed()) return false;
      const mixer = this.getMixer(channelId);
      if (!mixer) return false;
      operation.mixer=mixer;
      const nextFrame = musicFrames(pcm, feature.volume);
      operation.cut = mixer.playOptional({
        nextFrame: () => {
          if (allowed()) return filter?filter(nextFrame):nextFrame();
          this.stop('context-changed');
          return null;
        },
        cutOutput: output => this.cutOutput?.(channelId, output),
        ducking: this.ducking ? voiced=>this.ducking(voiced,trigger) : undefined,
        onStop: reason => {
          if (this.active === operation) this.active = null;
          if (reason.endsWith('-failed') || reason === 'output-error') this.reportFailure(reason);
          finished?.(reason);
        }
      });
      return Boolean(operation.cut);
    } catch {
      if (!operation.abort.signal.aborted) this.reportFailure('music-unavailable');
      return false;
    } finally {
      if (!operation.cut && this.active === operation) this.active = null;
    }
  }

  reportFailure(reason) {
    try { this.onFailure?.(reason); } catch {}
  }

  stop(reason = 'stopped') {
    const operation = this.active;
    if (!operation) return;
    this.active = null;
    operation.abort.abort();
    operation.cut?.(reason);
  }
}

module.exports = { SessionMusic, parseMusicConfig };
