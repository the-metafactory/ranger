# Live work on the local dashboard

The loopback `GET /api/state` response advertises `liveWorkVersion: 1` when Ranger can account for every current job and attention card. Existing dashboard fields stay available when the version is absent. Treat missing coverage as unavailable. A complete empty response means there are no observed attempts.

Ranger assigns an opaque attempt and supervisor session when it reserves a worker generation. A retry starts a fresh attempt. Opening a correlated substrate session replaces the session ID while preserving the attempt. Reading the same journal again preserves both. The journal records the start of the attempt and the start and completion of its correlated sessions. A long session can go dormant between these events. Neither polling nor process liveness updates `lastEvidenceAt`.

Principal waits carry `waitingOn: "principal"` in `needsYou`. A matching merge wait in `current` has the same attempt and session. An automatic merge with fresh pending checks on the reviewed head belongs only in `current` with `waitingOn: "other"`. Unresolved ownership prevents a complete reading. Cortex checks freshness, authorizes the caller, replaces local identifiers and links a principal wait to its existing card. The dashboard contains local operational details. Never forward the whole response to Wall.

## Upgrade

Upgrade the writer and dashboard together. Migration 0035 runs on the next writable journal open. The dashboard opens the journal read-only. It cannot reconstruct identities for earlier attempts. Legacy rows in either list can keep coverage unavailable until those rows leave the lists or a new attempt begins.

Run `bun test test/live-work-journal.test.ts test/serve-live-work.test.ts` against temporary journals.
