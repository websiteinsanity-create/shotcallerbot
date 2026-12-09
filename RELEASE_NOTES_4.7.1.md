# Shotcaller 4.7.1: release notes

Update from **4.7.0**. Companion: **GuildHub 1.47.1** (the only supported pair). Image tag `shotcaller:4.7.1`.
Deployment: **PORTAINER-RUNBOOK-1.47.1-4.7.1.md**. Built from the accepted 4.7.0 source (combined fingerprint
`2ae9614bffc624d08ef7245c88b041df14f0d9da4eb025a5eb6e8bc902375589`) plus the changes below; nothing else.

**No migration.** The runtime storage format (`runtime.json` version 1, forward layout) is unchanged. A data volume
that was already migrated for 4.7.0 is used as it is.

## Changes
1. **Session controls** (used by GuildHub 1.47.1):
   - `POST /session/distribute`: moves the given users from one staging voice channel into their party channels of the
     current session. Same rules as party cleanup: both ends must be channels of this guild with the bot's permissions,
     each user is re-checked right before the move, bots and anyone outside the staging channel are never moved,
     conflicting entries are skipped, a failed move is reported and never replaced by a disconnect. Runs as a party
     operation (exclusive with add/close/restart/end/pause) and is bound to the session id. At most 300 entries.
   - Existing `POST /session/add-party` and `POST /session/stop` (mode `move` / `disconnect`) are unchanged.
2. **Guild music library and playback**, opt-in:
   - Enabled only with `SHOTCALLER_MUSIC_ENABLED=1` **and** a valid `INSANITY_GUILD_ID`; then only for that guild
     (other guilds, including the Alliance partner, get 403). Default: off.
   - Manual, session-bound playback only; older autoplay and entrance configurations are not activated.
   - FFmpeg is installed in the image (`SHOTCALLER_FFMPEG_PATH`, default `/usr/bin/ffmpeg`). Tracks are decoded once
     and stored under `/app/data/music-library/<guildId>/` in the existing data volume (limits: 9 MB upload,
     240 s per track, 100 tracks, 192 MB per guild).
   - Turning music off (`SHOTCALLER_MUSIC_ENABLED=0`) does not affect voice relay, PTT or the Alliance Bridge.

## Compatibility
- Dependencies unchanged (lockfile identical apart from the version). The Docker image additionally contains `ffmpeg`.
- GuildHub 1.47.0 keeps working against 4.7.1 (no API removed); GuildHub 1.47.1 needs 4.7.1 for its new controls.
