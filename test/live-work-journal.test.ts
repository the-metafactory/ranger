import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../src/store/schema.ts";
import { FencedError, Journal } from "../src/journal.ts";

const node = { repo: "example/project", nodeId: "7" };
const time = (minute: number) => new Date(Date.UTC(2026, 11, 12, 10, minute));
const row = (journal: Journal) => journal.getWorker(node.nodeId, node.repo)!;
const reserve = (journal: Journal, minute: number) => {
 journal.insertWorker({ ...node, root: 1, status: "parked" });
 const generation = journal.reserveWorker(row(journal), {}, time(minute));
 if (generation === null) throw Error("Reservation failed");
 return { ...node, generation };
};
function facts(journal: Journal, worker = row(journal)) {
 return journal.liveWorkFactsFor([worker])?.get(worker);
}

test("a persisted reservation survives read-only reconnects and PID adoption, not journal reset", () => {
 const dir = mkdtempSync(join(tmpdir(), "ranger-identity-"));
 const path = join(dir, "journal.sqlite");
 try {
  const journal = new Journal(path);
  const { generation } = reserve(journal, 0);
  const initial = facts(journal);
  expect(initial).toEqual({
   attemptId: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
   sessionId: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
   lastEvidenceAt: time(0).toISOString(),
  });
  journal.adoptReservation(node.nodeId, node.repo, generation, 777);
  journal.close();
  const reader = Journal.openReadOnly(path)!;
  expect(reader.liveWorkFactsFor([])?.size).toBe(0);
  expect(facts(reader)).toEqual(initial);
  expect(facts(reader)).toEqual(initial);
  reader.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  const reset = new Journal(path);
  expect(reserve(reset, 0).generation).toBe(generation);
  expect(facts(reset)?.attemptId).not.toBe(initial?.attemptId);
  reset.close();
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test("handover rotates the opaque session, a retry fences the old attempt and late session completions", () => {
 const journal = new Journal(":memory:");
 const scope = { ...reserve(journal, 0), substrate: "codex", kind: "worker" } as const;
 const initial = facts(journal)!;
 const first = journal.startSubstrateSession(scope, time(1));
 const active = facts(journal)!;
 expect(active.attemptId).toBe(initial.attemptId);
 expect(active.sessionId).not.toBe(initial.sessionId);
 expect(active.lastEvidenceAt).toBe(time(1).toISOString());
 journal.endSubstrateSession(first, "ok", time(2));
 expect(facts(journal)).toEqual({ ...active, lastEvidenceAt: time(2).toISOString() });
 const second = journal.startSubstrateSession({ ...scope, kind: "review" }, time(3));
 const handover = facts(journal)!;
 expect(handover.attemptId).toBe(active.attemptId);
 expect(handover.sessionId).not.toBe(active.sessionId);
 expect(handover.lastEvidenceAt).toBe(time(3).toISOString());
 journal.endSubstrateSession(first, "failed", time(4));
 expect(facts(journal)).toEqual(handover);
 const prior = row(journal);
 reserve(journal, 5);
 const retry = facts(journal)!;
 expect(retry.attemptId).not.toBe(initial.attemptId);
 expect(retry.sessionId).not.toBe(handover.sessionId);
 expect(facts(journal, prior)).toBeUndefined();
 expect(journal.reserveWorker(prior, {}, time(6))).toBeNull();
 expect(() => journal.startSubstrateSession(scope, time(7))).toThrow(FencedError);
 journal.endSubstrateSession(second, "failed", time(8));
 expect(facts(journal)).toEqual(retry);
 journal.close();
});

test("legacy readers neither invent identities nor migrate, and malformed identities stay private", () => {
 const dir = mkdtempSync(join(tmpdir(), "ranger-legacy-"));
 const path = join(dir, "journal.sqlite");
 try {
  const journal = new Journal(path);
  reserve(journal, 0);
  journal.close();
  const db = new Database(path);
  db.run("UPDATE live_work SET session_id = '/private/session'");
  const malformed = Journal.openReadOnly(path)!;
  expect(facts(malformed)).toBeUndefined();
  malformed.close();
  db.run("DROP TABLE live_work");
  const legacy = Journal.openReadOnly(path)!;
  expect(legacy.liveWorkFactsFor([])).toBeUndefined();
  expect(facts(legacy)).toBeUndefined();
  legacy.close();
  expect(db.query("SELECT name FROM sqlite_master WHERE name='live_work'").get()).toBeNull();
  db.close();
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test("one schema check and one indexed evidence read cover every requested generation", () => {
 const dir = mkdtempSync(join(tmpdir(), "ranger-batch-"));
 const path = join(dir, "journal.sqlite");
 try {
  const journal = new Journal(path);
  reserve(journal, 0);
  const first = row(journal);
  const other = { ...node, repo: "example/other" };
  journal.insertWorker({ ...other, root: 1, status: "parked" });
  journal.reserveWorker(journal.getWorker(other.nodeId, other.repo)!, {}, time(2));
  const second = journal.getWorker(other.nodeId, other.repo)!;
  journal.close();
  const sqlite = new Database(path, { readonly: true });
  const queries: string[] = [];
  const db = drizzle(sqlite, { schema, logger: { logQuery(query) { queries.push(query); } } });
  const reader = new Journal(path, { db, close: () => sqlite.close() });
  queries.length = 0;
  const batch = reader.liveWorkFactsFor([second, { ...first, generation: 0 }, first]);
  expect(queries).toHaveLength(2);
  expect(batch?.size).toBe(2);
  expect(batch?.get(first)?.lastEvidenceAt).toBe(time(0).toISOString());
  expect(batch?.get(second)?.lastEvidenceAt).toBe(time(2).toISOString());
  reader.close();
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});
