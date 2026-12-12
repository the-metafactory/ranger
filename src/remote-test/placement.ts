import { Database } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { privateDirectory } from "./artifacts.ts";
import { isOperatorPrivate, privateOperatorPath } from "./baseline.ts";
import { NameSchema, RemoteTestJobSchema, RepositoryIdSchema, Sha256Schema } from "./contract.ts";
import { openWorkerDatabase, workerRequestDigest } from "./worker-ledger.ts";
import { WorkerRequestSchema, type WorkerRequest } from "./worker-request.ts";

const ledger = "worker-submissions.sqlite";
const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const job = RemoteTestJobSchema.innerType().shape;
const mode = z.enum(["default", "named", "auto"]);
const stamp = z.number().int().nonnegative().safe();
const target = z.object({
 executorId: NameSchema, alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/).optional(),
 observedAt: stamp.optional(), validUntil: stamp.optional(),
}).strict();
const refused = target.extend({
 decision: z.literal("refused"), reason: z.enum(["excluded", "manual", "stale", "busy", "unavailable", "policy", "expired", "capacity"]),
});
const candidate = z.discriminatedUnion("decision", [refused, target.extend({ decision: z.literal("selected") })]);
const targets = z.array(candidate).min(1).max(128).readonly();
const intent = z.object({
 requestId: token.optional(), attemptId: token.optional(), sessionId: token.optional(), mode: mode.optional(), targets: targets.optional(),
}).strict();
export type PlacementIntent = z.infer<typeof intent>;
const selection = z.object({
 requestId: token, repository: RepositoryIdSchema, scopeId: Sha256Schema, mode, targets,
}).strict();
const refusal = selection.extend({ generation: job.generation.optional(), targets: z.array(refused).min(1).max(128).readonly() });
const assignment = selection.extend({
 generation: job.generation, executorId: NameSchema, jobId: job.jobId, requestDigest: Sha256Schema,
 attemptId: token.optional(), sessionId: token.optional(),
});
const outcome = z.enum(["receipt", "refused", "not-sent"]);
const status = outcome.or(z.literal("pending"));
const decision = z.union([assignment, refusal]).superRefine((value, ctx) => {
 const selected = value.targets.filter(item => item.decision === "selected");
 const invalid = new Set(value.targets.map(item => item.executorId)).size !== value.targets.length ||
  value.targets.some(item => item.observedAt !== undefined && item.validUntil !== undefined && item.observedAt >= item.validUntil) ||
  (value.mode !== "auto" && value.targets.length !== 1);
 if (invalid || ("jobId" in value && (selected.length !== 1 || selected[0].executorId !== value.executorId ||
     (value.attemptId === undefined) !== (value.sessionId === undefined)))) {
  ctx.addIssue({ code: "custom", message: "Invalid placement decision" });
 }
});

export type PlacementRecord = z.infer<typeof selection> & Partial<z.infer<typeof assignment>> & {
 sequence: number; status: z.infer<typeof status>;
};

function initialize(db: Database) {
 db.run(`CREATE TABLE IF NOT EXISTS pending (scope TEXT PRIMARY KEY, job TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS legacy_submissions (job TEXT PRIMARY KEY, scope TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS placements (
   sequence INTEGER PRIMARY KEY AUTOINCREMENT,
   decision TEXT NOT NULL,
   status TEXT NOT NULL CHECK(status IN ('pending','receipt','refused','not-sent')),
   request TEXT AS (json_extract(decision,'$.requestId')) NOT NULL UNIQUE,
   job TEXT AS (json_extract(decision,'$.jobId')) UNIQUE,
   scope TEXT AS (json_extract(decision,'$.scopeId')) NOT NULL,
   generation INTEGER AS (json_extract(decision,'$.generation')),
   attempt TEXT AS (json_extract(decision,'$.attemptId')),
   repository TEXT AS (json_extract(decision,'$.repository')) NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS placement_progress (
   job TEXT PRIMARY KEY, digest TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('disconnected','receipt','adopted','verified')),
   receipt TEXT, revision TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending_job ON pending(job);
  CREATE INDEX IF NOT EXISTS placement_generation ON placements(scope,generation) WHERE job IS NOT NULL;
  CREATE INDEX IF NOT EXISTS placement_attempt ON placements(attempt);
  CREATE INDEX IF NOT EXISTS placement_latest ON placements(scope,sequence);
  CREATE INDEX IF NOT EXISTS placement_scope ON placements(repository,scope);`);
}

async function write(root: string, update: (db: Database) => boolean) {
 const db = await openWorkerDatabase(root, ledger);
 try {
  return db.transaction(() => {
   initialize(db);
   return update(db);
  }).immediate();
 } finally { db.close(); }
}

export async function recordPlacementRefusal(root: string, input: z.infer<typeof refusal>) {
 const entry = decision.parse(refusal.parse(input));
 return write(root, db => db.query("INSERT INTO placements(decision,status) VALUES (?,'refused') ON CONFLICT(request) DO NOTHING")
  .run(JSON.stringify(entry)).changes === 1);
}

export async function reservePlacement(root: string, input: WorkerRequest, placement: PlacementIntent = {}) {
 const request = WorkerRequestSchema.parse(input);
 const { scopeId, repository, generation, jobId, executorId } = request;
 const { requestId = jobId, attemptId, sessionId, mode = "default", targets = [{ executorId, decision: "selected" }] } = intent.parse(placement);
 const requestDigest = workerRequestDigest(request);
 const entry = decision.parse({ requestId, repository, scopeId, generation, mode, targets, jobId, executorId, requestDigest, attemptId, sessionId });
 return write(root, db => {
  const now = Date.now();
  if (entry.targets.some(item => item.decision === "selected" && (
   (item.observedAt !== undefined && item.observedAt > now) || (item.validUntil !== undefined && item.validUntil <= now)
  ))) return false;
  if (db.query("SELECT 1 FROM placements WHERE request=? OR job=?").get(requestId, jobId)) return false;
  if (db.query("SELECT 1 FROM legacy_submissions WHERE job=? UNION ALL SELECT 1 FROM pending WHERE job=? LIMIT 1").get(jobId, jobId)) return false;
  const latest = db.query<{ decision: string }, [string]>(
   "SELECT decision FROM placements WHERE scope=? AND job IS NOT NULL ORDER BY generation DESC LIMIT 1",
  ).get(scopeId);
  if (latest) {
   const previous = assignment.parse(JSON.parse(latest.decision));
   if (previous.generation > generation || previous.repository !== repository) return false;
   if (previous.generation === generation && (previous.executorId !== executorId || previous.attemptId !== attemptId || previous.mode !== mode)) return false;
  }
  if (attemptId && db.query("SELECT 1 FROM placements WHERE attempt=? AND (scope!=? OR generation!=?) LIMIT 1").get(attemptId, scopeId, generation)) return false;
  if (!db.query("INSERT INTO pending(scope,job,digest) VALUES (?,?,?) ON CONFLICT(scope) DO NOTHING")
   .run(scopeId, jobId, requestDigest).changes) return false;
  db.query("INSERT INTO placements(decision,status) VALUES (?,'pending')").run(JSON.stringify(entry));
  return true;
 });
}

export async function releasePlacement(root: string, input: WorkerRequest, result: z.infer<typeof outcome>, proof?: { receipt: string; revision: string | null }) {
 const request = WorkerRequestSchema.parse(input);
 const digest = workerRequestDigest(request);
 const terminal = outcome.parse(result);
 return write(root, db => {
  if (!db.query("DELETE FROM pending WHERE scope=? AND job=? AND digest=?").run(request.scopeId, request.jobId, digest).changes) return false;
  const saved = db.query<{ decision: string }, [string]>("SELECT decision FROM placements WHERE job=?").get(request.jobId);
  if (!saved) db.query("INSERT INTO legacy_submissions(job,scope,digest) VALUES (?,?,?)").run(request.jobId, request.scopeId, digest);
  if (saved && (assignment.parse(JSON.parse(saved.decision)).requestDigest !== digest ||
    !db.query("UPDATE placements SET status=? WHERE job=? AND status='pending'").run(terminal, request.jobId).changes)) {
   throw Error("Conflicting placement release");
  }
  if (saved && terminal === "receipt" && proof) {
   db.query("INSERT OR REPLACE INTO placement_progress(job,digest,stage,receipt,revision) VALUES (?,?,'receipt',?,?)")
    .run(request.jobId, digest, Sha256Schema.parse(proof.receipt), proof.revision);
  }
  return true;
 });
}

async function readLedger<T>(root: string, missing: T, lookup: (db: Database) => T, busyMs = 5000): Promise<T> {
 let path: string;
 try {
  await privateDirectory(root);
  path = await privateOperatorPath(join(root, ledger));
  const info = await lstat(path);
  if (!info.isFile() || !isOperatorPrivate(info) || info.nlink !== 1) throw Error("Unsafe placement ledger");
 } catch (error) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return missing;
  throw error;
 }
 const db = new Database(path, { readonly: true, strict: true });
 try {
  db.run(`PRAGMA busy_timeout=${busyMs}`);
  return db.transaction(() => lookup(db))();
 } finally { db.close(); }
}

function hasTable(db: Database, name: string) {
 return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== null;
}

interface StoredPlacement { sequence: number; decision: string; status: string }

function parsePlacement(row: StoredPlacement): PlacementRecord {
 const entry = decision.parse(JSON.parse(row.decision));
 if (!("jobId" in entry) && row.status !== "refused") throw Error("Invalid placement status");
 return { ...entry, sequence: row.sequence, status: status.parse(row.status) };
}

function history(db: Database, filter: string, ...params: (string | number)[]): PlacementRecord[] {
 if (!hasTable(db, "placements")) return [];
 const records = db.query<StoredPlacement, (string | number)[]>(
  `SELECT sequence,decision,status FROM placements WHERE ${filter} ORDER BY sequence DESC LIMIT 100`,
 ).all(...params);
 return records.reverse().map(parsePlacement);
}

function read(root: string, filter: string, ...params: (string | number)[]) {
 return readLedger(root, [], db => history(db, filter, ...params));
}

export async function matchesPlacementLookup(root: string, input: WorkerRequest) {
 const request = WorkerRequestSchema.parse(input);
 const { jobId, scopeId, generation, repository, executorId } = request;
 const digest = workerRequestDigest(request);
 return readLedger(root, false, db => {
  const placement = history(db, "job=?", jobId).at(0);
  if (placement) {
   return placement.jobId === jobId && placement.scopeId === scopeId && placement.generation === generation &&
    placement.repository === repository && placement.executorId === executorId && placement.requestDigest === digest;
  }
  for (const table of ["pending", "legacy_submissions"]) {
   if (!hasTable(db, table)) continue;
   const rows = db.query<{ scope: string; digest: string }, [string]>(
    `SELECT scope,digest FROM ${table} WHERE job=? LIMIT 2`,
   ).all(jobId);
   if (rows.length) return rows.length === 1 && rows[0].scope === scopeId && rows[0].digest === digest;
  }
  return false;
 });
}

export async function lookupPlacement(root: string, requestId: string): Promise<PlacementRecord | null> {
 return (await read(root, "request=?", token.parse(requestId))).at(0) ?? null;
}

const cursor = stamp.positive();

export function listPlacements(root: string, attemptId: string, beforeSequence?: number) {
 const id = token.parse(attemptId);
 return beforeSequence === undefined ? read(root, "attempt=?", id)
  : read(root, "attempt=? AND sequence<?", id, cursor.parse(beforeSequence));
}

export function listScopePlacements(root: string, repository: string, scopeId: string, beforeSequence?: number) {
 const repo = RepositoryIdSchema.parse(repository);
 const scope = Sha256Schema.parse(scopeId);
 return beforeSequence === undefined ? read(root, "repository=? AND scope=?", repo, scope)
  : read(root, "repository=? AND scope=? AND sequence<?", repo, scope, cursor.parse(beforeSequence));
}

export async function lookupJobPlacement(root: string, jobId: string): Promise<PlacementRecord | null> {
 return (await read(root, "job=?", job.jobId.parse(jobId))).at(0) ?? null;
}

type PlacementScope = Pick<PlacementRecord, "repository" | "scopeId" | "generation">;
export type PlacementOwner = Required<Pick<PlacementRecord, "repository" | "scopeId" | "generation" | "attemptId" | "sessionId">>;

export interface PlacementProgress {
 stage: "disconnected" | "receipt" | "adopted" | "verified";
 receipt: string | null;
 revision: string | null;
}

interface PlacementObservation {
 record: PlacementRecord;
 progress: PlacementProgress | null;
}

type ObservationRow = StoredPlacement & Omit<PlacementProgress, "stage"> & { stage: PlacementProgress["stage"] | null };

export function listPlacementObservations(root: string, scopes: readonly PlacementScope[]): Promise<PlacementObservation[] | undefined> {
 const pairs = scopes.map(({ repository, scopeId, generation }) =>
  [RepositoryIdSchema.parse(repository), Sha256Schema.parse(scopeId), stamp.optional().parse(generation)]);
 return readLedger(root, undefined, db => {
  if (!hasTable(db, "placements")) return undefined;
  const progress = hasTable(db, "placement_progress") ? "placement_progress"
   : "(SELECT NULL AS job,NULL AS digest,NULL AS stage,NULL AS receipt,NULL AS revision WHERE 0)";
  const rows = db.query<ObservationRow, [string]>(`WITH requested(repository,scope,generation) AS (
   SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)
  )
  SELECT p.sequence,p.decision,p.status,g.stage,g.receipt,g.revision FROM placements AS p
  LEFT JOIN ${progress} AS g ON p.job=g.job AND g.digest=json_extract(p.decision,'$.requestDigest')
   AND p.sequence=(SELECT max(sequence) FROM placements WHERE scope=p.scope AND job IS NOT NULL)
  WHERE p.sequence IN (
   SELECT (SELECT max(d.sequence) FROM placements AS d WHERE d.repository=r.repository AND d.scope=r.scope
    AND (d.generation=r.generation OR (d.generation IS NULL AND NOT EXISTS (
     SELECT 1 FROM placements AS newer WHERE newer.scope=d.scope AND newer.job IS NOT NULL AND newer.sequence>d.sequence
    )))) FROM requested AS r
   UNION
   SELECT p.sequence FROM requested AS r JOIN pending AS outstanding ON outstanding.scope=r.scope
    JOIN placements AS p ON p.job=outstanding.job AND p.scope=r.scope AND p.repository=r.repository
    AND p.generation=r.generation AND p.status='pending'
  ) ORDER BY p.sequence LIMIT 129`).all(JSON.stringify(pairs));
  if (rows.length > 128) throw Error("Placement observation limit exceeded");
  return rows.map(row => ({
   record: parsePlacement(row),
   progress: row.stage === null ? null : { stage: row.stage, receipt: row.receipt, revision: row.revision },
  }));
 }, 0);
}

function latest(db: Database, scopeId: string) {
 return history(db, "sequence=(SELECT max(sequence) FROM placements WHERE scope=? AND job IS NOT NULL)", scopeId).at(0);
}

export function markDisconnected(root: string, request: WorkerRequest) {
 const digest = workerRequestDigest(request);
 return write(root, db => db.query(`INSERT OR IGNORE INTO placement_progress(job,digest,stage)
  SELECT job,digest,'disconnected' FROM pending WHERE scope=? AND job=? AND digest=?`)
  .run(request.scopeId, request.jobId, digest).changes === 1);
}

export function advancePlacement(root: string, owner: PlacementOwner, revision: string, event: { adoptedJob: string } | "verified") {
 return write(root, db => {
  const row = latest(db, owner.scopeId);
  if (row?.status !== "receipt" || !row.jobId || !row.requestDigest ||
   row.generation !== owner.generation || row.repository !== owner.repository ||
   row.attemptId !== owner.attemptId || row.sessionId !== owner.sessionId) return false;
  if (event !== "verified" && row.jobId !== event.adoptedJob) return false;
  return db.query("UPDATE placement_progress SET stage=? WHERE job=? AND digest=? AND revision=? AND stage=?")
   .run(event === "verified" ? "verified" : "adopted", row.jobId, row.requestDigest, revision,
    event === "verified" ? "adopted" : "receipt").changes === 1;
 });
}
