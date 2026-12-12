import type { RangerConfig } from "./config.ts";
import { nodeKey } from "./forge-ref.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import type { LiveWorkFacts } from "./live-work-journal.ts";
import { journalOutcome, NEEDS_EYE_CI_RECOVERED_OUTCOME } from "./outcomes.ts";
import { type RecoveryState, recoveryReason } from "./recovery.ts";
import type { DashboardState } from "./serve.ts";
import type { NeedsYouEntry } from "./serve-parked.ts";

export interface LiveWorkFields extends Partial<LiveWorkFacts> {
 waitingOn?: "principal" | "other";
}

type ReadRecovery = (repo: string, nodeId: string) => RecoveryState | null;

function unresolvedRecovery(read: ReadRecovery, worker: WorkerRow) {
 const recovery = read(worker.repo, worker.nodeId);
 return recovery?.status === "complete" ? null : recovery;
}

function principalWait(read: ReadRecovery, worker: WorkerRow, card: NeedsYouEntry): boolean {
 if (card.queued !== null) return false;
 const recovery = unresolvedRecovery(read, worker);
 if (recovery) {
  if (card.status === "awaiting-merge") return false;
  return recovery.kind === "human" && recovery.status === "exhausted" && worker.outcome === journalOutcome(recoveryReason(recovery));
 }
 if (card.status === "awaiting-merge") return card.reason.class === "needs-eye";
 return card.reason.class === "review cap" || NEEDS_EYE_CI_RECOVERED_OUTCOME.test(worker.outcome ?? "");
}

function pendingChecks(worker: WorkerRow, merge: NeedsYouEntry, now: number): boolean {
 const pr = merge.pr;
 if (pr?.error !== null || pr.number !== worker.prNumber || worker.mergeMessageId !== null) return false;
 const view = pr.view;
 if (view?.number !== pr.number || view.state !== "open" || view.merged || view.draft || view.mergeable !== true ||
     view.ci !== "pending" || view.ciSource !== "checks" || view.headSha !== worker.verdictSha) return false;
 const readAt = Date.parse(view.readAt);
 return worker.startedAt !== null && readAt >= Date.parse(worker.startedAt) && readAt <= now && now - readAt < 5 * 60_000;
}

function validTimes({ lastEvidenceAt }: LiveWorkFacts, worker: WorkerRow, now: number): boolean {
 const start = worker.startedAt === null ? 0 : Date.parse(worker.startedAt);
 if (!(start >= 0 && start <= now)) return false;
 const evidence = Date.parse(lastEvidenceAt);
 return evidence >= start && evidence <= now;
}

export function withLiveWork(
 state: DashboardState, journal: Journal | null, workers: WorkerRow[], maps: RangerConfig["maps"], read: ReadRecovery,
): DashboardState {
 if (!journal || state.refreshError !== null || state.needsYouUnchecked.length > 0) return state;
 const subject = ({ repo, nodeId }: Pick<WorkerRow, "repo" | "nodeId">) => nodeKey(repo, nodeId);
 const entries = [...state.current, ...state.needsYou];
 const displayed = new Set(entries.map(subject));
 const visible = workers.filter(worker => displayed.has(subject(worker)));
 const snapshot = journal.liveWorkFactsFor(visible);
 if (!snapshot) return state;
 const byNode = new Map(visible.map(w => [subject(w), w]));
 const cards = new Map(state.needsYou.map(card => [subject(card), card]));
 const merges = new Map(state.awaitingMerge.map(merge => [subject(merge), merge]));
 const fields = new Map<string, LiveWorkFields>();
 const attempts = new Set<string>();
 const now = Date.parse(state.generatedAt);
 for (const entry of entries) {
  const key = subject(entry);
  if (fields.has(key)) continue;
  const worker = byNode.get(key);
  if (!worker) return state;
  const facts = snapshot.get(worker);
  if (!facts || attempts.has(facts.attemptId) || !validTimes(facts, worker, now)) return state;
  attempts.add(facts.attemptId);
  const card = cards.get(key);
  if (card) {
   if (!principalWait(read, worker, card)) return state;
   fields.set(key, { ...facts, waitingOn: "principal" });
  } else if (worker.status === "awaiting-merge") {
   const map = maps.find(m => m.repo === worker.repo && m.root === worker.root);
   const merge = merges.get(key);
   if (!map?.autoMerge || merge?.queued !== null || unresolvedRecovery(read, worker) || !pendingChecks(worker, merge, now)) return state;
   fields.set(key, { ...facts, waitingOn: "other" });
  } else {
   fields.set(key, facts);
  }
 }
 return {
  ...state,
  liveWorkVersion: 1,
  current: state.current.map(entry => ({ ...entry, ...fields.get(subject(entry)) })),
  needsYou: state.needsYou.map(entry => ({ ...entry, ...fields.get(subject(entry)) })),
 };
}
