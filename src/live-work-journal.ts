import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { RangerDb } from "./store/db.ts";
import { liveWork } from "./store/schema.ts";

type Occupant = Pick<typeof liveWork.$inferSelect, "repo" | "nodeId" | "generation">;
export type LiveWorkFacts = Pick<typeof liveWork.$inferSelect, "attemptId" | "sessionId" | "lastEvidenceAt">;

const opaqueId = () => randomBytes(16).toString("hex");
const identity = /^[a-f0-9]{32}$/;

function matches({ repo, nodeId, generation }: Occupant) {
 return and(eq(liveWork.repo, repo), eq(liveWork.nodeId, nodeId), eq(liveWork.generation, generation));
}

export function liveWorkFactsFor<T extends Occupant>(db: RangerDb, workers: T[]): Map<T, LiveWorkFacts> | undefined {
 if (!db.all(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'live_work'`).length) return undefined;
 const snapshot = new Map<T, LiveWorkFacts>();
 if (!workers.length) return snapshot;
 const requested = workers.map(({ repo, nodeId, generation }) => [repo, nodeId, generation]);
 const rows = db.all<LiveWorkFacts & { idx: number }>(sql`
  SELECT wanted.key AS idx, w.attempt_id AS attemptId, w.session_id AS sessionId, w.last_evidence_at AS lastEvidenceAt
  FROM json_each(${JSON.stringify(requested)}) AS wanted CROSS JOIN live_work AS w
  WHERE w.repo = json_extract(wanted.value, '$[0]') AND w.node_id = json_extract(wanted.value, '$[1]')
   AND w.generation = json_extract(wanted.value, '$[2]')
 `);
 for (const { idx, attemptId, sessionId, lastEvidenceAt } of rows) {
  if (!identity.test(attemptId) || !identity.test(sessionId)) continue;
  const time = Date.parse(lastEvidenceAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== lastEvidenceAt) continue;
  snapshot.set(workers[idx], { attemptId, sessionId, lastEvidenceAt });
 }
 return snapshot;
}

export function beginAttempt(db: RangerDb, { repo, nodeId, generation }: Occupant, at: string): void {
 const attempt = {
  generation, attemptId: opaqueId(), sessionId: opaqueId(), substrateSession: null, lastEvidenceAt: at,
 };
 db.insert(liveWork).values({ repo, nodeId, ...attempt })
  .onConflictDoUpdate({ target: [liveWork.repo, liveWork.nodeId], set: attempt }).run();
}

export function handoverSession(db: RangerDb, worker: Occupant, id: number, at: string): void {
 db.update(liveWork).set({
  sessionId: opaqueId(), substrateSession: id, lastEvidenceAt: sql`max(${liveWork.lastEvidenceAt}, ${at})`,
 }).where(matches(worker)).run();
}

export function completeSession(db: RangerDb, worker: Occupant, id: number, at: string): void {
 db.update(liveWork).set({ lastEvidenceAt: sql`max(${liveWork.lastEvidenceAt}, ${at})` })
  .where(and(matches(worker), eq(liveWork.substrateSession, id))).run();
}
