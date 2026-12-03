# Forward recovery

This is the recovery procedure for the development candidate. Rehearse on an isolated copy of the volume. The owner controls production deployment.

## Before migration

1. Stop all Shotcaller processes and disable automatic restarts for the maintenance window. Keep old images off this volume throughout the procedure. The migration tool expects a single operator and no concurrent writers.
2. Snapshot the full data directory to storage outside that directory. Include the ownership registry, last-channel data, and all other files. Keep the checkpoint encrypted and access restricted. Preserve the exact image ID and configuration separately through the existing operations process.
3. Restore that snapshot into an empty rehearsal directory. Verify checksums and verify that the ownership and session records are readable. Keep the original snapshot immutable.
4. With the new candidate source and Node runtime, run `node scripts/migrate-forward.cjs --migrate-offline /path/to/copied/data`. The command validates source data before replacing the legacy path, preserves the exact original runtime bytes with a recorded checksum, and writes the migration journal. Run `node scripts/migrate-forward.cjs --verify /path/to/copied/data` and `node scripts/check-upgrade.js /path/to/copied/data` before allowing any bot to open the migrated directory.
5. Keep a second snapshot of the entire migrated directory, including the directory named `runtime.json` and its sibling `runtime-forward`. Verify these are present after restoration. Empty directories must survive the backup mechanism.

The old startup reads `DATA_DIR/runtime.json` as a file. A directory at that location causes its runtime loader to refuse startup. The new startup separately requires validated data and a completed journal under `runtime-forward`. This does not protect alternate mounts or a deliberately removed guard. The brief gap before creating the directory still requires the stopped-writer maintenance boundary. The guard, migration journal and backup remain part of the runtime volume.

## Interrupted migration

Keep both versions stopped. Run the read-only `--verify` first. If it reports an incomplete migration, rerun `--migrate-offline` against the same directory. It verifies the original backup and staged state and resumes the existing journal. If the command detects changed, corrupt or missing data, retain the failed volume, investigate with the recorded checksums, and restore the verified pre-migration snapshot to a fresh isolated directory. Run migration there with the new tooling. Preserve the evidence until the new state is accepted.

## Failed deployment after successful migration

1. Stop the failing candidate. Preserve the entire failed volume and its diagnostics for investigation.
2. Restore the last verified compatible forward snapshot to a fresh directory. Verify the backup's checksums and run both read-only checks listed above. A valid restored snapshot keeps the startup guard and the completed migration journal.
3. Before reconnecting the replacement, confirm the approved compatible image, persistent mount, active session and owned channel IDs, outstanding creation and cleanup operations, bridge settings, and integration gates. Apply only a compatible forward version or hotfix. Do not start 4.6.0 against upgraded data.
4. Once starting a bot in the authorized validation environment, verify no duplicate channels, permanent channels are intact, active versus paused intent is restored, and pending cleanup or uncertain creation remains visible for reconciliation. Discord operations after a volume snapshot can differ from the snapshot. Reconcile current ownership and actual channel state before completing an old cleanup intent.

Offline tests cover idempotent migration, three interruption boundaries, original backup verification, compatible restore, and the guarded old runtime loader. The Docker volume, approved image, service supervisor and live Discord portions need separate validation. GuildHub uses its own documented operational snapshot and application import procedures under K4.
