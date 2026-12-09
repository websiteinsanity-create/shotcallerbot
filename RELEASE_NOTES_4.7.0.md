# Shotcaller 4.7.0 — release notes (upgrade from 4.6.0)

| | |
|---|---|
| Release | **Shotcaller 4.7.0**, image tag `shotcaller:4.7.0` |
| Upgrades from | **4.6.0**, package `shotcallerbot-v4.6.0.zip` (SHA-256 `f25c816f…0414`, core fingerprint `6f79404f…`). This is the reported production baseline; the running LIVE image has not been verified (INS-005). |
| Built from | The Shotcaller sources of the independently accepted release candidate **RC2.3** (combined fingerprint `cfa6a63f6af5a0d5611e18021126a14758b1f075a0ea67a8a8293848eaa3584d`), plus release versioning only. No functional change against RC2.3. Dependencies unchanged (same lockfile entries, same `node_modules` manifest). |
| Companion | **GuildHub 1.47.0**. This is the only supported pairing (see "Compatibility"). |
| Status | Prepared for release. **Not deployed. Release authorization (owner GO) is still required.** |

The RC builds still reported `4.6.0`, the same string as production. 4.7.0 reports its own version in the startup line
(`Shotcaller 4.7.0 online as …`), `package.json`, the image label and the compose tag.

## Mandatory upgrade steps

**The runtime data must be migrated offline before 4.7.0 starts for the first time.** Do this in the same authorized,
stopped-writer maintenance window as GuildHub 1.47.0. Details: `docs/forward-recovery.md`.

1. **Identify LIVE.** Record the running image ID and the startup line (version, Node). Verify the source against the 4.6.0 core fingerprint. Keep the prior image under an explicit rollback tag.
2. **Stop 4.6.0** and make sure nothing restarts it automatically.
3. **Snapshot** the entire data directory, preserving owner and modes (`DATA_DIR`, by default the volume mounted at `/app/data`).
4. **Migrate offline** with the 4.7.0 sources and Node runtime:
   - `node scripts/migrate-forward.cjs --migrate-offline <data-dir>`
   - then `node scripts/migrate-forward.cjs --verify <data-dir>`
   - then `node scripts/check-upgrade.js <data-dir>`

   The migration validates the source data, keeps the exact original bytes and is idempotent. If it was interrupted, keep both versions stopped, run `--verify`, then re-run `--migrate-offline` on the same directory.
5. **Snapshot the migrated directory**, including the **directory** named `runtime.json` (the fence that makes 4.6.0 refuse this data) and its sibling `runtime-forward`.
6. **Build** with the resolved base-image digest (`--build-arg NODE_IMAGE=node:22.23.4-bookworm-slim@sha256:<digest>`), tag `shotcaller:4.7.0`, and start it.
   - Verify the startup line `Shotcaller 4.7.0 online …`.
   - Reconcile the active session, owned channels and pending operations.
   - Only then start GuildHub 1.47.0.
7. **Never run 4.6.0 on the migrated volume.** See "Recovery".

## New features

- **Session lifecycle and ownership:**
  - Add a party to a running session (`/add-party`), with explicit resolution of an uncertain add or channel creation (`/resolve-party-add`, `/resolve-pending-create`, `/reconcile-party-add`).
  - Cancel a specific start attempt (`/cancel-start`) and restart a session (`/restart`).
  - End a session with options: move players to a destination or disconnect them. A repeated end honours new options.
  - Cold recovery after a restart, and targeted repair of confirmed missing owned party channels.
  - Optional managed destination for closed parties per guild (`PARTY_CLOSE_DESTINATIONS`, off when empty).
- **Alliance Bridge:**
  - six bridge permissions;
  - push-to-talk priority scoped to its source;
  - healthy routes are kept while others recover;
  - a rejected end no longer detaches the session from the bridge;
  - the Alliance can no longer lift Insanity settings by ending and restarting.
- **Forward runtime storage.** Session and bridge state moved to a journaled forward store (`runtime-forward`), with the offline migration above and a fence that keeps 4.6.0 off migrated data.
- **Attendance snapshot producer** (for GuildHub's new attendance path). It is implemented, but **not installed at startup**: the endpoint answers 404 and no capability is advertised. See "Disabled features".
- **Optional audio** (guild music libraries, queues, shared playback with soft ducking, individual entrance clips) is implemented but **disabled** (`musicEnabled: false`, fixed). See "Disabled features".

## Improvements and bug fixes (independent audit 2026-11-26, `CHANGES-audit-remediation.md`)

- **SEC-1:** `/additional-callers` is validated (snowflakes, at most 16, current `sessionId`); invalid lists can no longer make the next start impossible.
- **SES-6:** a repeated end honours the newly given options.
- **SES-2:** an add timeout without a channel no longer locks the session.
- **SES-1:** first versus replacement channel creation is unambiguous.
- **AUD-1:** an early push-to-talk press is no longer lost (pending priority per user and source, 1.5 s).
- **SEC-2:** an Alliance end/start can no longer override Insanity's settings.
- **SES-7:** a crash during party close no longer blocks the restore.
- **SES-8:** a rejected end no longer separates the session from the bridge.
- **Gated (inactive features):**
  - AUD-2: a music upload no longer blocks the voice clock;
  - AUD-4: the bridge jitter buffer no longer stays on local voice;
  - ATT-1/ATT-2: snapshot semantics.
- **Low-severity fixes** in `test/audit-low.test.cjs`.

## Security

- **API authentication:** repeated failed attempts are throttled (429 with `Retry-After`) instead of being answered indefinitely (SEC-5). GuildHub 1.47.0 backs off on key mismatch, so a misconfiguration does not trigger the throttle.
- **Bounded requests:**
  - voice presence for at most 50 channels per request (SEC-3);
  - every mutating call needs the current `sessionId`, and stale sessions are refused (409);
  - not-ready states answer 503 with `Retry-After` (restart, recovery, pending party add or channel creation, gateway not ready).
- **Network binding:** the control API can be bound to one address (`BIND_ADDRESS`, e.g. `127.0.0.1` behind a local proxy). Unset keeps the previous behaviour (all interfaces).
- **Container:**
  - base image pinned to `node:22.23.4-bookworm-slim`, with the digest supplied at build time (O20a);
  - `.dockerignore` also excludes `dist_out` (it already excluded `node_modules`, `data`, `.env`, `.git` and logs);
  - `verify-native.cjs` checks the native audio stack (Opus, DAVE) after the build.

## Configuration (new, all optional)

| Variable | Purpose |
|---|---|
| `PARTY_CLOSE_DESTINATIONS` | Managed party-closure destination per guild, as `guildId=channelId` pairs. **Leave empty** until the destination policy is approved. Malformed values stop the start with a clear error. |
| `BIND_ADDRESS` | Address the control API listens on; unset = all interfaces (unchanged behaviour). |
| `SHOTCALLER_FFMPEG_PATH` | Decoder path for the disabled optional audio; not needed while audio is disabled. |

Unchanged: `MAIN_BOT_TOKEN`, `CLIENT_ID`, ordered `RELAY_BOT_TOKENS`, `CONTROL_API_KEY`, `PORT` (8787), the role and
channel policy, the guild pair and the data mount (`/app/data`). No new ports or services.

## Disabled features and limitations

- **Attendance snapshot producer:** not installed. `/attendance-snapshot` answers 404 and no capability is advertised. GuildHub keeps using the legacy `/session` + `/voice-presence` path.
- **Optional audio** (music, entrance clips): disabled in code (`musicEnabled: false`). There is no switch to enable it. Whether the image provides FFmpeg/libopus for a later activation is an open operator decision.
- **Not verified for this release** (acceptance gates A07/A10/A11):
  - the real Docker target image and digest;
  - real Discord, voice, DAVE and latency against 4.6.0 under comparable load;
  - the migration on the real volume.

## Compatibility

- **GuildHub:** requires **1.47.0**, which sends the `sessionId` on every mutating call and handles the new 503/409/throttling responses. Older GuildHub versions are not supported with 4.7.0.
- **Runtime:** Node.js ≥ 22.12 (`engines`); the image uses `node:22.23.4-bookworm-slim`. Native modules: `@discordjs/opus` and `@snazzah/davey` (DAVE), rebuilt in the image by `npm ci`.
- **Data:** `runtime.json` schema version 1 is unchanged as a format; the 4.7.0 start requires the completed forward migration. 4.6.0 refuses migrated data (by design).
- **Dependencies:** unchanged from RC2.3. The lockfile differs from RC2.3 only in its root version.

## Recovery

**Forward-only** (D15, `docs/forward-recovery.md`, `RUNBOOK-ROLLBACK.md`):
- **Failed deployment:** keep both versions stopped and run `--verify`. Restore the **last verified compatible forward snapshot** to a fresh directory and start a compatible forward version.
- **Going back to 4.6.0** requires the original pre-migration snapshot and the prior image, and a separate owner decision.
- **Never** downgrade a migrated volume.

## Release identity

- 4.7.0 is reported by:
  - `package.json` and `package-lock.json`;
  - the startup log line;
  - the Dockerfile label `org.opencontainers.image.version`;
  - the compose tag `shotcaller:4.7.0`.

  `test/release-version.test.cjs` keeps them consistent.
- The runtime schema version (`runtime.json` `"version": 1`) is a storage format and unchanged.
- Historical version references in earlier documents are unchanged; `README.md` and `DEPLOYMENT_EN.md` mark their 4.4.1 content as historical.
