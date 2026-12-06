# Portainer runbook: GuildHub 1.47.1 + Shotcaller 4.7.1

Update of a running **GuildHub 1.47.0 + Shotcaller 4.7.0** stack. The same runbook ships in both release ZIPs.
Deployment needs the owner's explicit authorization; this document authorizes nothing by itself.

| | |
|---|---|
| GuildHub | `guildhub-1.47.1.zip` → image `guild-hall:1.47.1` |
| Shotcaller | `shotcallerbot-v4.7.1.zip` → image `shotcaller:4.7.1` |
| Content | VOD/Coaching YouTube consent for older sign-ins; Shotcaller session controls (add party channel, move players to their parties, stop with Move / Disconnect / Leave); guild music library and playback. Details: `RELEASE_NOTES_1.47.1.md`, `RELEASE_NOTES_4.7.1.md`. |
| Data | No migration and no new persisted format. Data volumes, the security ledger and the Shotcaller runtime state are used as they are. |

**No Shotcaller migration step.** The forward runtime migration was completed for 4.7.0; 4.7.1 uses the same storage
format. Do not run any migration command.

**Build from these ZIPs only.** Do not copy files into the running containers or into the existing (manually changed)
server folders, and do not combine these ZIPs with the earlier copy-in overlay. The `ReferenceError: botAdmin is not
defined` seen on the Shotcaller tab of LIVE came from such a manual mix; the released files are consistent.

## 0. Before you start
1. Note the current image IDs (keep them for rollback):
   `docker inspect --format '{{.Name}} {{.Image}}' guild-hall shotcaller`
   and tag them, e.g. `docker tag <guildhub-image-id> guild-hall:rollback-1.47.0` and
   `docker tag <shotcaller-image-id> shotcaller:rollback-4.7.0`.
2. Note the Node base-image digests the current images were built from (`docker image inspect <id>`; your build
   records) and use the same digests below.
3. Pick a quiet time: the update recreates both containers and ends a running voice session.
4. Keep the current stack definition (copy the Portainer stack editor content to a file).
5. Take a coherent backup of all persistent data **with both containers stopped**, so the GuildHub data and the
   security ledger are captured together (Portainer: stop the stack, or `docker stop guild-hall shotcaller`):
   ```
   mkdir -p /opt/backups && chmod 700 /opt/backups
   B=/opt/backups/pre-1.47.1-$(date +%Y%m%d-%H%M).tar.gz
   tar -C /opt/persistent_volume --numeric-owner -cpzf "$B" guildhub shotcallerbot
   tar -tzf "$B" > /dev/null && sha256sum "$B" | tee "$B.sha256"
   ```
   This covers `/opt/persistent_volume/guildhub/data`, `/opt/persistent_volume/guildhub/GUILDHUB_LEDGER` and
   `/opt/persistent_volume/shotcallerbot/data`. Start the stack again if you build the images later.

## 1. Prepare the sources (on the Docker host)
```
mkdir -p /opt/build/guildhub-1.47.1 /opt/build/shotcaller-4.7.1
sha256sum -c guildhub-1.47.1.zip.sha256 shotcallerbot-v4.7.1.zip.sha256
unzip -q guildhub-1.47.1.zip -d /opt/build/guildhub-1.47.1
unzip -q shotcallerbot-v4.7.1.zip -d /opt/build/shotcaller-4.7.1
cd /opt/build/guildhub-1.47.1 && sha256sum -c --quiet RELEASE_FILES.sha256 && echo "GuildHub manifest OK"
```
Use new, empty folders; leave the current build folders untouched as a rollback reference.

## 2. Build the images
```
cd /opt/build/shotcaller-4.7.1
docker build --build-arg NODE_IMAGE=node:22.23.4-bookworm-slim@sha256:<approved digest> -t shotcaller:4.7.1 .
cd /opt/build/guildhub-1.47.1
docker build --build-arg NODE_IMAGE=node:22.23.4-alpine@sha256:<approved digest> -t guild-hall:1.47.1 .
```
The Shotcaller image now also installs `ffmpeg` (music decoding); this needs the Debian package mirror during the build.

## 3. Check the images before using them
```
docker run --rm guild-hall:1.47.1 node --check /app/server.js
docker run --rm guild-hall:1.47.1 node --check /app/server-shotcaller.js
docker run --rm guild-hall:1.47.1 node -p "require('/app/package.json').version"          # 1.47.1
docker run --rm shotcaller:4.7.1 node -p "require('/app/package.json').version"           # 4.7.1
docker run --rm shotcaller:4.7.1 node verify-native.cjs                                   # libopus: yes
docker run --rm shotcaller:4.7.1 ffmpeg -version | head -1
docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' guild-hall:1.47.1 shotcaller:4.7.1
# Established image-against-manifest check (last line must start with "IMAGE CODE OK"):
docker run --rm --network none -v /opt/build/guildhub-1.47.1/deploy/rc4:/s:ro --entrypoint node guild-hall:1.47.1 /s/guildhub-image-verify.js /app
```
Stop here if any command fails.

## 4. Environment changes
| Service | Variable | Change |
|---|---|---|
| Shotcaller | `SHOTCALLER_MUSIC_ENABLED` | **New.** `0` (default, music off) or `1` (music on). Music also requires the existing `INSANITY_GUILD_ID`; it is then available only for that guild, never for the Alliance guild. |
| Shotcaller | `SHOTCALLER_FFMPEG_PATH` | Optional. Default `/usr/bin/ffmpeg` (installed in the image). Only set it if you know you need another path. |
| GuildHub | none | No new variables. |

Everything else stays exactly as it is: keys and tokens, `SHOTCALLER_URL` / `SHOTCALLER_API_KEY` / `CONTROL_API_KEY`,
`PARTY_CLOSE_DESTINATIONS`, `BIND_ADDRESS`, networks, ports, and all volume mounts
(`/opt/persistent_volume/guildhub/data:/data`, `/opt/persistent_volume/guildhub/GUILDHUB_LEDGER:/app/security-ledger`,
`/opt/persistent_volume/shotcallerbot/data:/app/data`). Leave `GUILDHUB_LEDGER_BOOTSTRAP` as it is in your stack; the
ledger is already established. Do not replace your stack YAML with the example `docker-compose.yml` files.

Reverse proxy in front of GuildHub: music uploads are JSON requests of up to about 13 MB to
`/api/shotcaller/music/library`. Raise a lower request body limit if you have one (Cloudflare's default allows it).

Recommendation: deploy with `SHOTCALLER_MUSIC_ENABLED=0` first, verify, then switch it to `1` in a second step.

## 5. Update the stack in Portainer
1. Stacks → your stack → Editor.
2. Shotcaller service: `image: shotcaller:4.7.1`; add `SHOTCALLER_MUSIC_ENABLED=0` (or `1`).
3. GuildHub service: `image: guild-hall:1.47.1`.
4. The stack must use the images built in step 2:
   - if your stack refers to images only (`image:` without a `build:` block), the tag change above is all;
   - if your stack still has a `build:` block with `pull_policy: build`, Portainer builds the image itself from that
     build context. Then either remove the `build:` block and keep only `image:` with the new tag, or point the build
     context to `/opt/build/guildhub-1.47.1` and `/opt/build/shotcaller-4.7.1` (and repeat step 3 on the result).
5. Update the stack ("Re-pull image" off). Order matters if you update services one by one: **Shotcaller first,
   then GuildHub** (GuildHub 1.47.1 uses the new Shotcaller endpoints; GuildHub 1.47.0 keeps working with 4.7.1).

## 6. Verify after the update
1. Both containers healthy; `docker inspect --format '{{.Image}}'` shows the new image IDs.
2. Shotcaller log: `Shotcaller 4.7.1 online as ...`; no runtime migration or upgrade error.
3. GuildHub: footer / Administration overview show version `1.47.1`.
4. Shotcaller → Session tab loads the session status (no `ReferenceError`), with and without an active session.
5. With an active session started from an event: Add party channel, Move players to parties (from your staging
   channel), then Stop session → Move players to your lobby. Check the channels in Discord after each step.
6. Pause and resume a session: nobody is moved. PTT and caller audio work as before.
7. VOD or Coaching page with a user who has been signed in since before the update: "Load YouTube videos for this
   session" works; "Withdraw" works.
8. If music is enabled: Administration → Operations → Audio Configuration: upload a short approved test track, see it
   in the list; restart Shotcaller and see it still listed. Session → Session Music: play it in a party channel, stop
   it. Speak with PTT while music plays. An Alliance or read-only user has no music controls.

## 7. Turning music off
Set `SHOTCALLER_MUSIC_ENABLED=0` and update the stack (recreates Shotcaller). Voice relay, PTT and the Alliance Bridge
are not affected. Uploaded tracks stay in `/opt/persistent_volume/shotcallerbot/data/music-library/` and are available
again when music is switched back on.

## 8. Rollback
1. In the stack editor set the images back to the previous ones (`guild-hall:rollback-1.47.0`,
   `shotcaller:rollback-4.7.0`, or the image IDs noted in step 0); remove `SHOTCALLER_MUSIC_ENABLED`.
2. Update the stack. Roll back **both** services together.
3. No data restore is needed: 1.47.1/4.7.1 write no new data format. The music library folder is ignored by 4.7.0 and
   can stay. Audit entries written by 1.47.1 stay readable.
4. Only if data was damaged by something else: stop the stack, move the current folders aside (do not delete them),
   restore the backup from section 0, item 5, and start the stack with the prior images:
   ```
   docker stop guild-hall shotcaller
   cd /opt/persistent_volume && mv guildhub guildhub.failed-$(date +%Y%m%d-%H%M) && mv shotcallerbot shotcallerbot.failed-$(date +%Y%m%d-%H%M)
   tar -C /opt/persistent_volume --numeric-owner -xpzf /opt/backups/pre-1.47.1-<timestamp>.tar.gz
   ```
   Data and ledger must always be restored together from the same backup. Never edit the ledger or the runtime files
   by hand. (The detailed GuildHub recovery runbooks are in the GuildHub repository under `docs/release/`; they are not
   part of the release ZIP.)

## Not covered by the release verification
See the verification report delivered with this release: Docker images of these exact sources, real Discord voice,
PTT, audible music playback and LIVE behaviour have to be verified in steps 3 and 6.
