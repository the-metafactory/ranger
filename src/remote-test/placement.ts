import { Database } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { REMOTE_TEST_LIMITS } from "./profiles.ts";
import { privateDirectory } from "./artifacts.ts";
import { isOperatorPrivate, privateOperatorPath } from "./baseline.ts";
import { NameSchema, RemoteTestJobSchema, RepositoryIdSchema, Sha256Schema } from "./contract.ts";
import { PlacementHandleSchema, PlacementIntentSchema } from "./placement-intent.ts";
import { openWorkerDatabase, validWorkerCleanup, workerBundleDigest, workerRequestDigest } from "./worker-ledger.ts";
import { PLACEMENT_MAX_AGE_MS, WorkerRefusalSchema, WorkerRequestSchema, type WorkerRequest, type WorkerRefusal } from "./worker-request.ts";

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
 executorId: NameSchema.optional(),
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
 refusalReason: WorkerRefusalSchema.optional(),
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
  CREATE TABLE IF NOT EXISTS placement_admissions (
   request TEXT PRIMARY KEY, host TEXT, endpoint TEXT, fingerprint TEXT NOT NULL, intent TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS placement_rejections (job TEXT PRIMARY KEY, receipt TEXT NOT NULL) STRICT;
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

async function write<T>(root: string, update: (db: Database) => T) {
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
 if (request.requiresSharedSlot) return false;
 return write(root, db => {
  const outstanding = db.query(`SELECT 1 FROM pending
   CROSS JOIN placements AS p ON p.job=pending.job
   CROSS JOIN placement_admissions AS a ON a.request=p.request LIMIT 1`).get();
  if (outstanding) return false;
  const pool = db.query(`SELECT 1 FROM placements AS p JOIN placement_admissions AS a ON a.request=p.request
   WHERE p.scope=? AND p.generation=? AND p.job IS NOT NULL LIMIT 1`).get(request.scopeId, request.generation);
  return !pool && reserve(db, request, placement) === true;
 });
}

function reserve(db: Database, request: WorkerRequest, placement: PlacementIntent) {
 const { scopeId, repository, generation, jobId, executorId } = request;
 const { requestId = jobId, attemptId, sessionId, mode = "default", targets = [{ executorId, decision: "selected" }] } = intent.parse(placement);
 const requestDigest = workerRequestDigest(request);
 const entry = decision.parse({ requestId, repository, scopeId, generation, mode, targets, jobId, executorId, requestDigest, attemptId, sessionId });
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
 const now = Date.now();
 if (request.requiresSharedSlot && now >= request.deadlineMs) return "expired" as const;
 if (entry.targets.some(item => item.decision === "selected" && (
  (item.observedAt !== undefined && item.observedAt > now) || (item.validUntil !== undefined && item.validUntil <= now)
 ))) return "stale" as const;
 if (!db.query("INSERT INTO pending(scope,job,digest) VALUES (?,?,?) ON CONFLICT(scope) DO NOTHING")
  .run(scopeId, jobId, requestDigest).changes) return false;
 db.query("INSERT INTO placements(decision,status) VALUES (?,'pending')").run(JSON.stringify(entry));
 return true;
}

interface ReceiptProof {
 receipt: string;
 revision: string | null;
 cleanupConfirmed?: true;
 cleanupAt?: number;
}

export async function releasePlacement(root: string, input: WorkerRequest, result: z.infer<typeof outcome>, evidence?: ReceiptProof | WorkerRefusal) {
 const request = WorkerRequestSchema.parse(input);
 const digest = workerRequestDigest(request);
 const terminal = outcome.parse(result);
 const proof = typeof evidence === "string" ? undefined : evidence;
 const reason = terminal === "refused" ? WorkerRefusalSchema.optional().parse(evidence) : undefined;
 if (terminal === "receipt" && !validWorkerCleanup(request, proof ?? {})) return false;
 return write(root, db => {
  if (!db.query("DELETE FROM pending WHERE scope=? AND job=? AND digest=?").run(request.scopeId, request.jobId, digest).changes) return false;
  const saved = db.query<{ decision: string }, [string]>("SELECT decision FROM placements WHERE job=?").get(request.jobId);
  if (!saved) db.query("INSERT INTO legacy_submissions(job,scope,digest) VALUES (?,?,?)").run(request.jobId, request.scopeId, digest);
  if (saved && (assignment.parse(JSON.parse(saved.decision)).requestDigest !== digest ||
    !db.query("UPDATE placements SET status=? WHERE job=? AND status='pending'").run(terminal, request.jobId).changes)) {
   throw Error("Conflicting placement release");
  }
  if (saved && reason) {
   db.query("UPDATE placements SET decision=json_set(decision,'$.refusalReason',?) WHERE job=?").run(reason, request.jobId);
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

export async function matchesPlacementLookup(root: string, input: WorkerRequest, hostId?: string, endpointDigest?: string) {
 const request = WorkerRequestSchema.parse(input);
 const { jobId, scopeId, generation, repository, executorId } = request;
 const digest = workerRequestDigest(request);
 return readLedger(root, false, db => {
  const placement = history(db, "job=?", jobId).at(0);
  if (request.requiresSharedSlot && (!hostId || !endpointDigest || !placement || !hasTable(db, "placement_admissions") ||
   !db.query("SELECT 1 FROM placement_admissions WHERE request=? AND host=? AND endpoint=?").get(placement.requestId, hostId, endpointDigest))) return false;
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
 stage: "disconnected" | "receipt" | "rejected" | "adopted" | "verified";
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
  const stage = hasTable(db, "placement_rejections") ? `CASE WHEN g.stage='receipt' AND EXISTS (
   SELECT 1 FROM placement_rejections AS r WHERE r.job=g.job AND r.receipt=g.receipt
  ) THEN 'rejected' ELSE g.stage END` : "g.stage";
  const rows = db.query<ObservationRow, [string]>(`WITH requested(repository,scope,generation) AS (
   SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)
  )
  SELECT p.sequence,p.decision,p.status,${stage} AS stage,g.receipt,g.revision FROM placements AS p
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

type PlacementEvent = { adoptedJob: string } | "verified" | { rejectedJob: string; requestDigest: string; receipt: string };

export function advancePlacement(root: string, owner: PlacementOwner, revision: string, event: PlacementEvent) {
 return write(root, db => {
  const row = latest(db, owner.scopeId);
  if (row?.status !== "receipt" || !row.jobId || !row.requestDigest ||
   row.generation !== owner.generation || row.repository !== owner.repository ||
   row.attemptId !== owner.attemptId || row.sessionId !== owner.sessionId) return false;
  if (event !== "verified" && "rejectedJob" in event) {
   if (row.jobId !== event.rejectedJob || row.requestDigest !== event.requestDigest) return false;
   return db.query(`INSERT OR IGNORE INTO placement_rejections(job,receipt)
    SELECT job,receipt FROM placement_progress WHERE job=? AND digest=? AND receipt=? AND revision=? AND stage='receipt'`)
    .run(row.jobId, row.requestDigest, event.receipt, revision).changes === 1;
  }
  if (event !== "verified" && row.jobId !== event.adoptedJob) return false;
  return db.query(`UPDATE placement_progress SET stage=? WHERE job=? AND digest=? AND revision=? AND stage=?
   AND NOT EXISTS (SELECT 1 FROM placement_rejections AS r WHERE r.job=placement_progress.job AND r.receipt=placement_progress.receipt)`)
   .run(event === "verified" ? "verified" : "adopted", row.jobId, row.requestDigest, revision,
    event === "verified" ? "adopted" : "receipt").changes === 1;
 });
}

export const PlacementSampleSchema = z.object({
 linux: z.object({ proofDigest: Sha256Schema, workerFreeCores: stamp, workerFreeMemoryBytes: stamp }).strict().optional(),
 observedAt: stamp, validUntil: stamp, healthy: z.boolean(), isolated: z.boolean(),
 freeMemoryBytes: stamp, freeCores: z.number().finite().nonnegative(), available: z.boolean(),
 cleanupConfirmed: z.boolean(), testsIdle: z.boolean(),
}).strict();

export const PlacementCandidateSchema = z.object({
 deadlineMs: stamp.optional(),
 executorId: NameSchema, hostId: NameSchema, endpointDigest: Sha256Schema, handle: PlacementHandleSchema, alias: target.shape.alias.unwrap(),
 repository: RepositoryIdSchema, manualOnly: z.boolean(), excluded: z.boolean(), sample: PlacementSampleSchema.optional(),
}).strict();
export type PlacementCandidate = z.infer<typeof PlacementCandidateSchema>;

interface AdmissionOptions {
 saveRequest?: (request: WorkerRequest) => undefined;
 attemptId: string;
 sessionId: string;
 target?: string;
 defaultTarget?: string;
 prefer?: readonly string[];
 exclude?: readonly string[];
 candidates: readonly PlacementCandidate[];
}

type Admission =
 | { kind: "reserved"; request: WorkerRequest; validUntil: number }
 | { kind: "refused"; reasons: z.infer<typeof refused>["reason"][] }
 | { kind: "conflict" }
 | { kind: "replay"; record: PlacementRecord };

export const MEMORY_WITH_RESERVE = REMOTE_TEST_LIMITS.memoryBytes + 1024 ** 3;
function ineligible(
 item: PlacementCandidate, request: Pick<WorkerRequest, "repository" | "deadlineMs">, mode: PlacementRecord["mode"],
 excluded: readonly string[], now: number,
): z.infer<typeof refused>["reason"] | undefined {
 if (item.excluded || excluded.includes(item.handle)) return "excluded";
 if (item.repository !== request.repository) return "policy";
 if (item.manualOnly && mode !== "named") return "manual";
 if (request.deadlineMs <= now) return "expired";
 return sampleRefusal(item.sample, now);
}

export function sampleRefusal(sample: PlacementCandidate["sample"], now: number): z.infer<typeof refused>["reason"] | undefined {
 if (!sample) return "unavailable";
 if (sample.observedAt > now || now >= sample.validUntil || now - sample.observedAt >= PLACEMENT_MAX_AGE_MS) return "stale";
 if (!sample.isolated) return "policy";
 if (!sample.healthy || !sample.cleanupConfirmed) return "unavailable";
 if (!sample.testsIdle || !sample.available) return "busy";
 if (sample.linux && (sample.linux.workerFreeCores < REMOTE_TEST_LIMITS.cpuCores ||
  sample.linux.workerFreeMemoryBytes < REMOTE_TEST_LIMITS.memoryBytes)) return "capacity";
 if (sample.freeCores < REMOTE_TEST_LIMITS.cpuCores || sample.freeMemoryBytes < MEMORY_WITH_RESERVE) return "capacity";
 return undefined;
}

function rankCandidates(options: AdmissionOptions) {
 const { prefer, exclude } = options;
 const requested = PlacementIntentSchema.parse({ target: options.target ?? PlacementHandleSchema.parse(options.defaultTarget), prefer, exclude });
 const mode: PlacementRecord["mode"] = options.target === undefined ? "default" : requested.target === "auto" ? "auto" : "named";
 const candidates = z.array(PlacementCandidateSchema).min(1).max(2).parse(options.candidates);
 for (const key of ["handle", "executorId", "hostId"] as const) {
  if (new Set(candidates.map(item => item[key])).size !== candidates.length) throw Error("Duplicate placement candidate");
 }
 const priority = ({ handle }: PlacementCandidate) => {
  const rank = requested.prefer?.indexOf(handle) ?? -1;
  return rank < 0 ? Infinity : rank;
 };
 const ranked = candidates.filter(item => mode === "auto" || requested.target === item.handle)
  .sort((a, b) => priority(a) - priority(b) || (a.executorId < b.executorId ? -1 : 1));
 return { mode, requested, candidates, ranked };
}

export async function admitPlacement(root: string, input: Omit<WorkerRequest, "executorId">, options: AdmissionOptions): Promise<Admission> {
 const attemptId = token.parse(options.attemptId);
 const sessionId = token.parse(options.sessionId);
 const { mode, requested, candidates, ranked } = rankCandidates(options);
 const template = WorkerRequestSchema.parse({ ...input, executorId: candidates[0].executorId });
 const { jobId: requestId, generation, repository, scopeId } = template;
 const intentHash = workerBundleDigest(Buffer.from(JSON.stringify([mode, requested])));
 const fingerprint = workerBundleDigest(Buffer.from(JSON.stringify([
  { ...template, executorId: undefined }, attemptId, sessionId, intentHash,
 ])));
 return write<Admission>(root, db => {
  const saved = history(db, "request=?", requestId).at(0);
  if (saved) {
   const same = db.query("SELECT 1 FROM placement_admissions WHERE request=? AND fingerprint=?").get(requestId, fingerprint);
   return same ? { kind: "replay", record: saved } : { kind: "conflict" };
  }
  const prior = latest(db, scopeId);
  if (prior && (prior.repository !== repository || prior.status === "pending" || (prior.generation ?? 0) > generation)) return { kind: "conflict" };
  if (prior?.generation === generation) {
   const bound = ranked.find(item => item.executorId === prior.executorId);
   if (prior.attemptId !== attemptId || !bound ||
    !db.query("SELECT 1 FROM placement_admissions WHERE request=? AND intent=? AND host=? AND endpoint=?")
     .get(prior.requestId, intentHash, bound.hostId, bound.endpointDigest)) return { kind: "conflict" };
  }
  const remember = (item: PlacementCandidate | null) => db.query("INSERT INTO placement_admissions(request,host,endpoint,fingerprint,intent) VALUES (?,?,?,?,?)")
   .run(requestId, item?.hostId ?? null, item?.endpointDigest ?? null, fingerprint, intentHash);
  const occupied = db.query<{ host: string | null; executor: string | null }, []>(`
   SELECT a.host, json_extract(p.decision,'$.executorId') AS executor FROM pending AS outstanding
   LEFT JOIN placements AS p ON p.job=outstanding.job AND p.scope=outstanding.scope
   LEFT JOIN placement_admissions AS a ON a.request=p.request LIMIT 2`).all();
  const rejected: z.infer<typeof refused>[] = [];
  if (!ranked.length) rejected.push({ decision: "refused", reason: "policy" });
  for (const item of ranked) {
   const { executorId, alias, hostId, sample } = item;
   if (prior?.generation === generation && prior.executorId !== executorId) continue;
   const deadlineMs = Math.min(template.deadlineMs, item.deadlineMs ?? Infinity);
   const reason = ineligible(item, { repository, deadlineMs }, mode, requested.exclude ?? [], Date.now());
   const busy = occupied.length >= 2 || occupied.some(other => !other.host || other.host === hostId || other.executor === executorId);
   if (!sample || reason || busy) {
    rejected.push({ executorId, alias, decision: "refused", reason: reason ?? "busy" });
    continue;
   }
   const { observedAt } = sample;
   const validUntil = Math.min(sample.validUntil, observedAt + PLACEMENT_MAX_AGE_MS);
   const request = WorkerRequestSchema.parse({
    ...template, executorId, deadlineMs, requiresSharedSlot: true, capacityObservedAt: observedAt, capacityValidUntil: validUntil,
    ...(sample.linux && { capacityProofDigest: sample.linux.proofDigest }),
   });
   const selected = { executorId, alias, observedAt, validUntil, decision: "selected" } as const;
   const result = reserve(db, request, { attemptId, sessionId, mode, targets: [...rejected, selected] });
   if (!result) return { kind: "conflict" };
   if (result !== true) {
    rejected.push({ executorId, alias, decision: "refused", reason: result });
    continue;
   }
   options.saveRequest?.(request);
   remember(item);
   return { kind: "reserved", request, validUntil };
  }
  const entry = refusal.parse({ requestId, generation, repository, scopeId, mode, targets: rejected });
  db.query("INSERT INTO placements(decision,status) VALUES (?,'refused')").run(JSON.stringify(entry));
  remember(null);
  return { kind: "refused", reasons: entry.targets.map(item => item.reason) };
 });
}
