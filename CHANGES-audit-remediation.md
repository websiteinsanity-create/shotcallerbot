# Shotcaller – Audit-Remediation (Independent Audit 2026-11-26)

- **Basis:** Kandidat `2026-11-25-validation.2` mit echtem Linux-Dependency-Bundle (Node 24.21.0, Opus nativ, FFmpeg 6.1.1).
- **Ergebnis:** `npm test` zweimal hintereinander als `ubuntu` grün: **225/225** (Baseline 173/173; 52 neue Tests). Logs: `/home/ubuntu/dev/sc-audit-logs/final-run1.log`, `final-run2.log`.
- **Kein** Git, kein Netzwerk, kein Deployment, kein echtes Discord. Fortschritt: `/home/ubuntu/dev/PROGRESS-SC.txt`; Checkpoint `/home/ubuntu/dev/sc-ckpt-latest`.
- **Inaktiv per Default, bestätigt:** `musicEnabled` bleibt fest `false`, Startup installiert keinen `attendancePreview`. Die Audit-Probe `inactive.cjs` liefert nach den Änderungen dieselben 404 wie vorher (`sc-audit-logs/probes-after.log`). Keine neue Umgebungsvariable oder API schaltet Musik oder Attendance ein. `BIND_ADDRESS` betrifft nur das Netzwerk-Interface.
- **Failing-before-Auszüge:** `sc-audit-logs/<ID>-before.log`. Die neuen Tests wurden gegen den unveränderten Code ausgeführt, bevor der Fix geschrieben wurde. Probe-Gegenlauf nach den Fixes: `sc-audit-logs/probes-after.log`. Die Audit-Proben „bestehen“, solange der Fehler auftritt; nach dem Fix scheitern sie also absichtlich.

## Neue Testdateien

- `test/audit-sec1.test.cjs`
- `test/audit-session.test.cjs` (SES-6/2/1/7)
- `test/audit-audio.test.cjs` (AUD-1/4)
- `test/audit-bridge.test.cjs` (SEC-2, SES-8)
- `test/audit-attendance.test.cjs` (ATT-1/2)
- `test/audit-music-load.test.cjs` (AUD-2)
- `test/audit-low.test.cjs` (niedrige Befunde)

Hilfsdateien liegen in `test/helpers/`: Session-Harness und Bridge-Harness aus den bestehenden Tests bzw. Proben, dazu ein API-Caller. `test/fixtures/` gehört nicht zum Glob `test/*.cjs`.

## Hoch

### SEC-1 – `/additional-callers` macht den nächsten Start unmöglich
- **Ursache:** IDs wurden ungeprüft per `runtime.remember` persistiert, es gab keine Obergrenze und keine `sessionId`-Prüfung. Der Forward-Loader verweigert jede Datei mit einem ungültigen Datensatz.
- **Fix:**
  - **API:** `sessionId` ist Pflicht (fehlt → 400, veraltet → 409). Jede ID muss ein String sein, der `^\d{15,25}$` erfüllt. Duplikate werden entfernt, erlaubt sind höchstens 16 (`MAX_ADDITIONAL_CALLERS`). Scheitert das Speichern, wird der Set im Speicher zurückgesetzt und die API antwortet 500. Der Discord-Menüpfad setzt ebenfalls zurück.
  - **Prüfung vor jedem Schreiben:** Neu ist `runtime-state.assertWritable()` in `Runtime.write()`. Geschrieben wird nur, was der Loader unverändert als `current` akzeptiert. Das gilt für Sessions und Bridge.
  - **Quarantäne im Forward-Modus:** Eine einzelne ungültige Session wird byte-genau unter `quarantine[guildId].record` aufbewahrt, statt den Start abzubrechen. Das Original bleibt als `runtime.json.before-repair-*` erhalten. Die betroffene Gilde bleibt gesperrt: `reserveStart` antwortet 409, es gibt keinen Restore, und der Startup-Sweep überspringt sie. `pendingStatus` meldet `quarantined:true`. Alle anderen Gilden booten.
  - **Integrität bleibt gewahrt:** Strukturschäden, ungültige Bridge-Daten, eine ungültige Quarantäne und ein neueres Schema verweigern den Start weiterhin.
- **Test:** `audit-sec1.test.cjs` (11 Tests). Before: 10/11 rot, z. B. Status 200 statt 400; Neustart mit „Forward runtime state failed validation“.

### SES-6 – Ein wiederholtes End ignoriert neue Optionen
- **Ursache:** `current.endOptions ?? endOptions`. Persistierte Cleanup-Pending-Einträge ließen sich nicht mit neuen Optionen wiederholen.
- **Fix:**
  - Ausdrücklich übergebene Optionen ersetzen die eines gescheiterten Versuchs. Ein Retry ohne Optionen nutzt die gespeicherten.
  - Während `stopping` führen abweichende Optionen zu 409, gleiche zu 200.
  - Neu ist `Runtime.endPersisted()` mit der Route `/stop` ohne Live-Session: Für Cleanup-Pending- oder `pendingCreate`-Datensätze werden die neuen, validierten Optionen gespeichert und das Cleanup sofort angestoßen. Ein optionales `logicalSessionId`-Binding wird geprüft.
- **Test:** `audit-session.test.cjs` SES-6/SES-6b. Before: „the guild is free again: actual true“, „Missing expected rejection“, persistiert 409.

### SES-2 – Add-Timeout ohne Channel sperrt die Session
- **Fix:**
  - **Neue Mutation:** `POST /session/resolve-party-add` (`sessionId`, optional `confirmAbsent`), entspricht `lifecycle.resolvePendingPartyAdd`.
  - **Mit Nachweis:** Das Audit-Log wird nach dem gespeicherten Operationsgrund durchsucht. Mit Treffer wird der Channel übernommen; es gibt keinen Duplikat-Channel.
  - **Ohne Nachweis:** Nur mit Operator-Bestätigung und frühestens 60 s nach `requestedAt`, das jetzt mitgespeichert wird. Es wird nichts gelöscht.
  - **End:** Läuft trotz unbestätigtem Add weiter. Der Orphan-Kandidat wird mit seinem Audit-Grund protokolliert.
  - **Bekannte Add-Channels:** Ein bestätigter, noch nicht angehängter Add-Channel wird bei End mit aufgeräumt.
  - **Restore:** Ein persistiertes Cleanup mit unbestätigtem Add blockiert nicht mehr.
- **Test:** SES-2 (5 Tests). Before: `resolvePendingPartyAdd is not a function`, End 409, Cleanup `[]`.

## Mittel

### SES-1 – Unklares Erst- oder Ersatz-Anlegen
- **Fix:**
  - Jedes Anlegen (Erst-, Ersatz- und Kategorie-Channel) erhält vorab einen Grund `Shotcaller channel creation <logical> / <uuid>`. Er wird als `pendingCreateOperation` persistiert; der Loader validiert das Feld, es ist optional.
  - **Neue Mutation:** `POST /session/resolve-pending-create`. Ein Audit-Treffer wird übernommen; danach setzt die Recovery das Relay wieder an, ohne zweites Anlegen. Ohne Treffer gilt: Bestätigung und 60 s Wartezeit.
  - End ist erlaubt und protokolliert den Orphan-Kandidaten.
  - Ein persistiertes `pendingCreate` lässt sich nach einem Neustart per `/stop` beenden, über `endPersisted`.
- **Test:** SES-1 (5 Tests). Before: kein Grund (`undefined`), Orphan-Log „not recorded“, `resolvePendingCreate` fehlte.
- **SES-1b:** Wurde bereits durch `endPersisted` (SES-6) behoben. Den Before-Beleg liefert die Probe „SES-lock“: `reserveStart` 409, Restore verweigert.

### AUD-1 – Früher PTT-Tastendruck ging verloren
- **Fix:** Ein ausstehender Halt pro Nutzer und Quelle (`pendingPriority`, 1,5 s) nur für bereite Relays bzw. die Main-Verbindung. `onVoiceStateUpdate` wendet ihn an und prüft dabei vollständig neu.
  - **Verworfen wird er bei:** Release, Ablauf, Landung in einem anderen Channel, Quellen-Reset, Pause oder `clearSpeechWindows`.
- **Test:** `audit-audio.test.cjs`. Before: „the early hold is applied …: actual undefined“.

### SEC-2 – Alliance hebt Insanity-Vorgaben per End und Start auf
- **Fix:**
  - Ein Alliance-End speichert `insanityHold`: Insanity-Pause (`pausedBy`), Swipe, Insanity-eigene Unterdrückungen und Mains. Der Hold wird persistiert und im Loader validiert.
  - Ein späterer Alliance-Start wendet ihn wieder an. Swipe greift, sobald die Infrastruktur aktiv ist.
  - Ein Insanity-End oder -Start verwirft den Hold. Alliance-Start bleibt möglich (bestehendes Verhalten, Test `start(B)`), kann aber keine Insanity-Vorgabe mehr aufheben.
- **Test:** `audit-bridge.test.cjs`. Before: `paused` actual false.

### SES-7 – Absturz während Close Party blockiert den Restore
- **Fix:**
  - Scheitert das Close beim Restore (Spieler nicht verschiebbar, Ziel weg), wird die Session mit offenem `pendingPartyClose` wiederhergestellt.
  - `Runtime.retryPendingClose` wiederholt das Close alle 30 s im Hintergrund.
  - Ein offenes Close desselben Channels darf mit neu gewählten, validierten Optionen wiederholt werden (analog SES-6).
- **Test:** SES-7 (2 Tests). Before: Restore stoppte vor dem Anchor-Fetch; Optionswechsel 409.

### SES-8 – Abgelehntes End trennt die Session von der Bridge
- **Fix:** `bridgeChoice` wird vor `validating-end` geprüft (`Runtime.requireBridgeChoice`). `bridge.session()` behandelt `validating-end` als verbunden.
- **Test:** `audit-bridge.test.cjs` SES-8. Before: Routing ging verloren bzw. TypeError.

### AUD-2 (gated) – Musik-Upload blockiert die Sprachuhr
- **Fix:**
  - **API:** Musik-Bodies werden als Bytes gelesen. Ab 64 KiB laufen JSON-Parse, Base64-Prüfung und Dekodierung im Worker `src/music-upload-worker.js`, das Ergebnis wird übertragen. Es gibt höchstens einen Worker zur Zeit, Timeout 15 s.
  - **Validierte Bytes:** Gehen über einen Symbol-Key an die Bibliothek. JSON kann diesen Key nicht erzeugen.
  - **Decoder:** Liefert Chunks und schreibt sie sequenziell per libuv mit `sync()`, ohne `Buffer.concat` von 46 MB.
  - **Load:** `allocUnsafe` statt eines 46-MB-Zero-Fill.
- **Test:** `audit-music-load.test.cjs`, mit Spionen auf `JSON.parse`, `Buffer.concat` und Base64 im Main-Thread. Before: `parseMusicBody` fehlte.
- **Messung** (`AUD-2-measure.log`, 239-s-MP3, offline): maximale Verspätung der 20-ms-Uhr vorher 46,9 ms bzw. 20,4 ms, nachher 2,9 ms bzw. 5,0 ms.

### AUD-4 (gated) – Bridge-Jitterpuffer bleibt in der lokalen Sprache
- **Fix:** `VoiceMixer.setBufferMs()`. `AudioRouter.mixer()` setzt bei jedem Zugriff den Puffer des aktuellen Besitzers: lokal 0, Bridge `bufferMs`.
- **Test:** Before: `bufferFrames` actual 5 statt 0 bzw. 0 statt 2.

### ATT-1 / ATT-2 (gated)
- **ATT-1:** Belegung kommt nur noch für angefragte Channels. Parties erscheinen nur als `sessionChannelIds`. Die 25er-Grenze gilt für die Anfrage.
- **ATT-2:** Bei `pendingPartyAdd` oder `pendingCreate` antwortet der Snapshot mit 503 und `Retry-After: 2`.
- **Test:** `audit-attendance.test.cjs`. Before: 3 Einträge statt 1, 409, 200 statt 503.

## Niedrig (`test/audit-low.test.cjs`, Before: `LOW-before.log`)

| ID | Fix |
|---|---|
| SEC-3 | `voice-presence`: höchstens 50 eindeutige IDs (sonst 400) und höchstens 25 REST-Lookups pro Anfrage; der Rest meldet `found:false`. Bewusst 50 statt 25: GuildHub sendet 12 Parties plus unbegrenzte Extra-Channels (`server.js:1161`), und die Route soll für gültige Anfragen kompatibel bleiben. |
| SEC-4 | `/mute` und `/additional-callers` verlangen `sessionId`. `/stop` verlangt sie, sobald eine Session existiert; ohne Session bleibt `{}` erlaubt. Begründung siehe unten. |
| SEC-5 | Vergleich über `timingSafeEqual` auf SHA-256-Digests. 20 Fehlversuche in 60 s sperren die Adresse für 60 s (429, `Retry-After`). `BIND_ADDRESS` ist optional; der Default bleibt alle Interfaces. Doku in `docs/02-Hosting.md` (Firewall, TLS, `network_mode: host`). Deployment-Konfiguration unverändert. |
| SEC-6 | Musik-Routen antworten mit 404 für Gilden, in denen der Bot nicht ist, bevor Speicher angelegt wird. Der Admin-Header gilt weiter pro Gilde (D10: jede Gilde verwaltet ihre lokale Musik), also keine Beschränkung auf Insanity. |
| SES-4 | `queuePartyRecovery` nimmt Löschungen auch während `validating-end`, `recovering`, `starting` und `restarting` an. Neue periodische Besitzprüfung aus dem Gateway-Cache (`Runtime.checkOwnedChannels`, alle 60 s, ohne REST). |
| SES-5 | `/mute` speichert zuerst und setzt bei Fehler zurück; außerdem `s.audio?.`. `/dedicated` mit `s.audio?.`. Discord-Mute-Button mit `s.audio?.`. |
| SES-9 | `party-channels.json` wird atomar geschrieben (eindeutiger Temp-Name, fsync von Datei und Verzeichnis). Eine beschädigte Datei kommt in Quarantäne (`.corrupt-*`), mit lauter Logzeile. |
| SES-10 | Rollback, wenn der erste Checkpoint in `closeParty` scheitert (umgesetzt mit SES-7). |
| AUD-3 (gated) | Decoder in eigener Prozessgruppe. Bei Timeout wird die Gruppe beendet; `exit` mit offen gehaltenen Pipes schließt nach 1 s ab. Timeout ist konfigurierbar (`decodeTimeoutMs`). |
| AUD-5 | `suppress-caller` stoppt nur die Streams dieses Callers (`AudioRouter.stopUser`) statt `resetAudio()`. |
| ATT-4 | Ungenutzter Collector mit Mitglieder-Abfrage pro Nutzer: verschoben nach `test/fixtures/attendance-observation-collector.cjs` und als Fixture markiert (D20). Die VA-01-Tests bleiben erhalten. |

## Geänderte bestehende Assertions und Fixtures

1. **`test/package-c-api.test.cjs`:** `/stop {}` mit aktiver Session erwartete 200, jetzt 400, plus neue Prüfung `/stop {sessionId}` → 200 (SEC-4).
   - **Beleg, dass GuildHub die `sessionId` immer sendet:** RC4 (`/home/claude/src/rc4/server-shotcaller.js:107`) und der aktuelle Stand (`/home/ubuntu/dev/work/server-shotcaller.js:116`) rufen `/stop` nur über `stopOwnedSession` auf, mit `current.sessionId ? {sessionId,…} : {}`.
   - Dieser Bot meldet für jeden existierenden Session-Datensatz eine `sessionId` (`idOf` bzw. `startAttemptId`). `{}` kommt also nur, wenn keine Session existiert, und das bleibt erlaubt.
2. **`test/lifecycle.test.cjs`:** Der Stop-Test übergibt jetzt `sessionId` (SEC-4).
3. **`test/attendance-snapshot.test.cjs` und `test/attendance-preview-api.test.cjs`:** Erwartete die provisorische Vereinigungsmenge (Party-Belegung ohne Anfrage, 409 bei 25 plus Parties). Jetzt gilt „requested-only“ gemäß der v1-Empfehlung im Vertrag (ATT-1). Der Coverage-Test fragt die spätere Party ausdrücklich an.
4. **Nur Fixtures, keine Assertions:**
   - Die vm-Harnesses in `startup-readiness`, `diagnostics` und `lifecycle` liefern jetzt `node:crypto`, weil `session.js` und `api.js` `randomUUID` bzw. `timingSafeEqual` benötigen.
   - `attendance-observation.test.cjs` lädt den Collector aus `test/fixtures`.

## Hinweise (dokumentiert, Verhalten unverändert)

- **ATT-3:** Eine degradierte Session liefert weiter dauerhaft 503. Ob dabei das Retry-Budget aus D04 verbraucht wird, müssen GuildHub und Shotcaller gemeinsam entscheiden.
  - ATT-2 verwendet ebenfalls 503. Ein dauerhaft offenes `pendingPartyAdd` bzw. `pendingCreate` ist jetzt über die Resolve-Mutationen auflösbar.
- **ARCH-1:** Der 20-ms-Producer-Takt (`setInterval`) korrigiert seine Abweichung nicht. Gemessen offline: etwa ein Frame alle 2,5 s pro Mixer; das bestand schon in 4.6.0. Nicht geändert, weil eine Änderung des Taktgebers eine echte Discord-Messung braucht (Gate D07).

## Offen / Rückfragen

1. **GuildHub muss angepasst werden (Breaking für die Integration):** RC4 und der aktuelle Stand senden `/mute` als `{muted}` (`server-shotcaller.js:1124`) und `/additional-callers` als `{userIds}` (`:1151`), jeweils **ohne** `sessionId`. Mit diesem Kandidaten antworten beide Steuerungen 400, bis GuildHub die `sessionId` aus dem Session-Status mitsendet.
   - Umgesetzt wie beauftragt (SEC-1, SEC-4). Vor dem Rollout zwingend in GuildHub nachziehen, oder es braucht eine Owner-Entscheidung für eine Übergangsregel.
2. **Neue Operator-Abläufe brauchen eine GuildHub-UI:** `resolve-party-add`, `resolve-pending-create` und `/stop` mit neuen Optionen für persistierte Cleanups. Bis dahin sind sie nur per API erreichbar. End funktioniert trotz unklarer Anlegevorgänge auch ohne diese UI.
3. **Operator-bestätigtes Abbrechen** (ohne Audit-Nachweis, nach 60 s) kann einen tatsächlich angelegten Channel verwaisen lassen. Er wird nicht gelöscht, sondern mit Audit-Grund protokolliert. Owner-Freigabe für diese Abwägung empfohlen.
4. **Quarantäne-Reparatur:** Für eine quarantänierte Gilde gibt es kein Tool zur Reparatur, nur manuelles Bearbeiten der Datei bei gestopptem Bot. Ein Reparaturskript fehlt noch.
5. **SEC-3:** 50 statt der vom Audit genannten 25 IDs, wegen der unbegrenzten GuildHub-Extras (siehe oben). Alternativ sollte GuildHub die Extras begrenzen.
6. **SEC-2:** Eine Alliance kann Swipe weiterhin indirekt beenden, indem sie die eigene Session pausiert, weil Swipe nur bei aktiver Infrastruktur gilt. Das ist bestehende Swipe-Semantik und war nicht Teil des Befunds.
7. **SES-10:** Scheitert der zweite Checkpoint nach erfolgreichem Close, spiegelt der Speicher den tatsächlichen Zustand wider, die Datei hält noch das offene Close. Ein Restore wiederholt das Close idempotent (der Channel ist dann schon weg).
8. **Weiter offen wie im Audit:** echtes Discord, Voice- und Latenzmessung, Docker/POSIX, LIVE. Release bleibt NO-GO, bis diese Gates erfüllt sind.
