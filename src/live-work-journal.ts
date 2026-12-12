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

export function hasLiveWork(db: RangerDb): boolean {
 return db.all(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'live_work'`).length === 1;
}

export function liveWorkFacts(db: RangerDb, worker: Occupant): LiveWorkFacts | undefined {
 if (!hasLiveWork(db)) return undefined;
 const facts = db.select({
  attemptId: liveWork.attemptId, sessionId: liveWork.sessionId, lastEvidenceAt: liveWork.lastEvidenceAt,
 }).from(liveWork).where(matches(worker)).get();
 if (!facts || !identity.test(facts.attemptId) || !identity.test(facts.sessionId)) return undefined;
 const time = Date.parse(facts.lastEvidenceAt);
 if (!Number.isFinite(time) || new Date(time).toISOString() !== facts.lastEvidenceAt) return undefined;
 return facts;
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
