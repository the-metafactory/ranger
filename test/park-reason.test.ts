import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { PARK_TEXT } from "../eslint.config.ts";
import { Journal } from "../src/journal.ts";
import { ciOnlyPark } from "../src/merge-desk.ts";
import { needsEyeCiRecoveredOutcome, reviewCapOutcome } from "../src/outcomes.ts";
import { heldByFreshStart, heldPark, OTHER, parkReason, plainPark, recoveryPark, startFailurePark, type Park } from "../src/park-reason.ts";
import { recordRecovery } from "../src/recovery.ts";
import { classifyReason } from "../src/serve-parked.ts";
import { seedLegacyRoots } from "../src/store/legacy-roots.ts";

const REPO = "acme/widgets";
const ID = "7";
const cap: Park = { sentence: reviewCapOutcome({ repo: REPO, blockers: 1, majors: 0, round: 2, pr: 7 }), reason: { kind: "review-cap", headMoved: false } };
const opaque: Park = { sentence: "stopped for a reason only the data names", reason: { kind: "policy-blocked" } };

let dir: string;
let path: string;
let journal: Journal;
beforeEach(() => {
 dir = mkdtempSync(join(tmpdir(), "ranger-park-reason-"));
 path = join(dir, "state.sqlite");
 journal = new Journal(path);
 journal.insertWorker({ nodeId: ID, repo: REPO, root: 1, status: "running" });
});
afterEach(() => {
 journal.close();
 rmSync(dir, { recursive: true, force: true });
});

const row = () => journal.getWorker(ID, REPO)!;
const shown = () => classifyReason(row(), [], [], 2).class;
const raw = (sql: string, ...values: (string | null)[]) => {
 const db = new Database(path);
 try { db.run(sql, values); } finally { db.close(); }
};

describe("the journal's park write", () => {
 test("stores the reason beside the unchanged sentence, and readers use the reason", () => {
  journal.updateWorker(ID, REPO, { status: "parked", park: opaque });
  expect(row().outcome).toBe(opaque.sentence);
  expect(parkReason(row())).toEqual({ kind: "policy-blocked" });
  expect(shown()).toBe("policy blocked");
 });

 test("every write path that takes a new outcome alone drops the old reason", () => {
  const writes: Record<string, () => void> = {
   update: () => { journal.updateWorker(ID, REPO, { status: "success", outcome: "closed" }); },
   cleared: () => { journal.updateWorker(ID, REPO, { outcome: null }); },
   upsert: () => { journal.upsertWorker({ nodeId: ID, repo: REPO, root: 1, status: "released", outcome: "released" }); },
   reserve: () => { expect(journal.reserveWorker(row(), { outcome: null })).not.toBeNull(); },
   reservation: () => {
    const generation = journal.reserveWorker(row())!;
    expect(journal.updateReservation(ID, REPO, generation, { status: "released", outcome: "claim held" })).toBe(true);
   },
   stop: () => {
    journal.updateWorker(ID, REPO, { status: "running" });
    expect(journal.requestStop(ID, REPO, row().generation, "stopped by the operator", new Date())).toBe(true);
   },
  };
  for (const [name, write] of Object.entries(writes)) {
   journal.updateWorker(ID, REPO, { status: "parked", park: opaque });
   expect(row().parkReason, name).not.toBeNull();
   write();
   expect(row().parkReason, name).toBeNull();
  }
 });

 test("a resume keeps sentence and reason together, and the next park replaces both", () => {
  journal.updateWorker(ID, REPO, { status: "parked", park: opaque });
  journal.reserveWorker(row());
  expect(row().outcome).toBe(opaque.sentence);
  expect(parkReason(row())).toEqual(opaque.reason);
  journal.updateWorker(ID, REPO, { status: "parked", park: cap });
  expect(row().outcome).toBe(cap.sentence);
  expect(shown()).toBe("review cap");
 });
});

test.each<[string, Park["reason"]]>([
 ["merge gate failed (ci-green): build hit its rate limit", { kind: "merge-gate", check: "ci-green" }],
 ["tests (bun test) failed after the worker (exit 1) — output tail: api hit its rate limit", { kind: "tests-failed" }],
 ["worker exited 1: the api hit its capacity limit", OTHER],
])("a park that names a limit shows as capped whatever reason is stored: %s", (sentence, reason) => {
 journal.updateWorker(ID, REPO, { status: "parked", park: { sentence, reason } });
 expect(parkReason(row())).toEqual(reason);
 expect(shown()).toBe("substrate capped");
});

describe("a stored reason that cannot be trusted", () => {
 test("an older ranger that changes the outcome and not the column leaves no reason a reader trusts", () => {
  journal.updateWorker(ID, REPO, { status: "parked", park: opaque });
  raw("UPDATE workers SET outcome = ? WHERE node_id = ?", cap.sentence, ID);
  expect(row().parkReason).not.toBeNull();
  expect(shown()).toBe("review cap");
  raw("UPDATE workers SET outcome = NULL WHERE node_id = ?", ID);
  expect(parkReason(row())).toEqual(OTHER);
 });

 test.each([
  ["an unknown kind", (s: string) => s.replace("policy-blocked", "from-the-future")],
  ["broken JSON", (s: string) => s.slice(0, -3)],
  ["another shape", () => "[1]"],
  ["an empty string", () => ""],
 ])("%s falls back to the sentence", (_name, damage) => {
  journal.updateWorker(ID, REPO, { status: "parked", park: { ...cap, reason: opaque.reason } });
  expect(shown()).toBe("policy blocked");
  raw("UPDATE workers SET park_reason = ? WHERE node_id = ?", damage(row().parkReason!), ID);
  expect(shown()).toBe("review cap");
 });
});

describe("a park that wraps another", () => {
 const scope = "node:test";
 const human = (evidence: string) => recordRecovery(journal, scope, { kind: "human", operation: "human-decision", evidence, action: "decide" });

 test("a recovery that is asked again keeps the cause of the park it holds", () => {
  const park = recoveryPark(human(cap.sentence), { kind: "review-cap", headMoved: false });
  journal.updateWorker(ID, REPO, { status: "parked", park });
  expect(shown()).toBe("review cap");
  expect(heldPark(journal, scope, row())).toEqual(park);
  journal.updateWorker(ID, REPO, { status: "parked", park: cap });
  expect(heldPark(journal, scope, row()).reason).toEqual({ kind: "recovery", recovery: "human", cause: OTHER });
 });

 test("an outage recorded after the park is shown as the outage, not as the older cause", () => {
  journal.updateWorker(ID, REPO, { status: "parked", park: recoveryPark(human(cap.sentence), { kind: "review-cap", headMoved: false }) });
  const outage = recordRecovery(journal, "node:outage", { kind: "infrastructure", operation: "worker-spawn", evidence: "no PID", action: "restore" });
  expect(classifyReason(row(), [], [], 2, outage).class).toBe("transient");
 });

 test("a failed start keeps the reason the node parked for", () => {
  journal.updateWorker(ID, REPO, { status: "parked", park: cap });
  journal.updateWorker(ID, REPO, { park: startFailurePark(row(), "no PID") });
  expect(row().outcome).toBe(`${cap.sentence}\n[worker-start] no PID`);
  expect(shown()).toBe("review cap");
  expect(heldByFreshStart(row())).toBe(false);
 });

 test("a failed start ends the CI-recovered watch, as the sentence did", () => {
  journal.updateWorker(ID, REPO, { status: "parked", lane: "implement", phase: "awaiting-merge",
   park: { sentence: needsEyeCiRecoveredOutcome({ head: "a".repeat(40) }), reason: { kind: "ci-recovered" } } });
  expect(ciOnlyPark(row())).toBe(true);
  journal.updateWorker(ID, REPO, { park: startFailurePark(row(), "no PID") });
  expect(ciOnlyPark(row())).toBe(false);
 });

 test("a failed fresh start holds further claims, from the data or from an older row's text", () => {
  const park = startFailurePark({ outcome: null }, "no PID", true);
  journal.updateWorker(ID, REPO, { status: "parked", park });
  expect(heldByFreshStart(row())).toBe(true);
  raw("UPDATE workers SET park_reason = NULL WHERE node_id = ?", ID);
  expect(heldByFreshStart(row())).toBe(true);
  journal.updateWorker(ID, REPO, { park: plainPark("released by hand") });
  expect(heldByFreshStart(row())).toBe(false);
 });
});

test("the migration adds the column under an open older ranger and changes no row", () => {
 const file = join(dir, "previous.sqlite");
 const older = new Database(file, { create: true });
 try {
  older.run("PRAGMA journal_mode = WAL");
  older.run("PRAGMA busy_timeout = 5000");
  seedLegacyRoots(older, [], {});
  older.run("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)");
  const migrations = readMigrationFiles({ migrationsFolder: join(import.meta.dir, "../drizzle") });
  const applied = migrations.map(m => m.folderMillis);
  expect(applied).toEqual([...applied].sort((a, b) => a - b));
  for (const migration of migrations.filter(m => m.folderMillis < 1_792_713_600_000)) {
   for (const statement of migration.sql) older.run(statement);
   older.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.folderMillis]);
  }
  for (const [id, outcome] of [["1", cap.sentence], ["2", null]]) {
   older.run("INSERT INTO workers (node_id, repo, root, status, outcome) VALUES (?, ?, 1, 'parked', ?)", [id!, REPO, outcome!]);
  }
  const columns = older.query<{ name: string }, []>("PRAGMA table_info(workers)").all().map(c => c.name);
  expect(columns).not.toContain("park_reason");
  const read = older.query(`SELECT ${columns.join(", ")} FROM workers ORDER BY node_id`);
  const before = read.all();

  const migrated = new Journal(file);
  try {
   expect(read.all()).toEqual(before);
   expect(older.query("SELECT count(*) AS n FROM workers WHERE park_reason IS NOT NULL").get()).toEqual({ n: 0 });
   expect(classifyReason(migrated.getWorker("1", REPO)!, [], [], 2).class).toBe("review cap");
   migrated.updateWorker("2", REPO, { park: opaque });
   older.run("UPDATE workers SET outcome = ? WHERE node_id = '2'", [cap.sentence]);
   expect(classifyReason(migrated.getWorker("2", REPO)!, [], [], 2).class).toBe("review cap");
  } finally { migrated.close(); }
 } finally { older.close(); }
});

test("lint refuses a park pattern, or a match on a row's outcome, outside the reason module", () => {
 const linter = new Linter({ configType: "flat" });
 const flagged = (code: string) => linter
  .verify(code, [{ files: ["**/*.ts"], languageOptions: { parser: tseslint.parser }, rules: { "no-restricted-syntax": ["error", ...PARK_TEXT] } }], "x.ts")
  .map(m => m.line);
 expect(flagged([
  'import { REVIEW_CAP_OUTCOME } from "./outcomes.ts";',
  'import { parseHeadPark } from "./outcomes.ts";',
  'if (/^review cap/.test(row.outcome ?? "")) stop();',
  'if (row.outcome?.includes("[worker-start]")) stop();',
  'import { reviewCapOutcome, journalOutcome } from "./outcomes.ts";',
  'if (["code"].includes(close.outcome.kind)) stop();',
 ].join("\n"))).toEqual([1, 2, 3, 4]);
});
