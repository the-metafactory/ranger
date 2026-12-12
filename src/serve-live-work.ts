import type { RangerConfig } from "./config.ts";
import { nodeKey } from "./forge-ref.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import type { LiveWorkFacts } from "./live-work-journal.ts";
import { journalOutcome, NEEDS_EYE_CI_RECOVERED_OUTCOME } from "./outcomes.ts";
import { activeRecovery, nodeRecoveryScope, recoveryReason } from "./recovery.ts";
import type { DashboardState } from "./serve.ts";
import type { NeedsYouEntry } from "./serve-parked.ts";

export interface LiveWorkFields extends Partial<LiveWorkFacts> {
 waitingOn?: "principal" | "other";
}

function principalWait(journal: Journal, worker: WorkerRow, card: NeedsYouEntry): boolean {
 if (card.queued !== null) return false;
 if (card.status === "awaiting-merge") return card.reason.class === "needs-eye";
 const recovery = activeRecovery(journal, nodeRecoveryScope(worker.repo, worker.nodeId));
 if (recovery && recovery.status !== "complete") {
  return recovery.kind === "human" && recovery.status === "exhausted" && worker.outcome === journalOutcome(recoveryReason(recovery));
 }
 return card.reason.class === "review cap" || NEEDS_EYE_CI_RECOVERED_OUTCOME.test(worker.outcome ?? "");
}

function pendingChecks(worker: WorkerRow, merge: NeedsYouEntry | undefined, now: number): boolean {
 const pr = merge?.pr;
 if (!pr || pr.error !== null || pr.number !== worker.prNumber || worker.mergeMessageId !== null) return false;
 const view = pr.view;
 if (!view || view.number !== pr.number || view.state !== "open" || view.merged || view.draft ||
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
 state: DashboardState, journal: Journal | null, workers: WorkerRow[], maps: RangerConfig["maps"],
): DashboardState {
 if (!journal?.hasLiveWork() || state.refreshError !== null || state.needsYouUnchecked.length > 0) return state;
 const subject = ({ repo, nodeId }: Pick<WorkerRow, "repo" | "nodeId">) => nodeKey(repo, nodeId);
 const byNode = new Map(workers.map(w => [subject(w), w]));
 const cards = new Map(state.needsYou.map(card => [subject(card), card]));
 const merges = new Map(state.awaitingMerge.map(merge => [subject(merge), merge]));
 const fields = new Map<string, LiveWorkFields>();
 const attempts = new Set<string>();
 const now = Date.parse(state.generatedAt);
 for (const entry of [...state.current, ...state.needsYou]) {
  const key = subject(entry);
  if (fields.has(key)) continue;
  const worker = byNode.get(key);
  if (!worker) return state;
  const facts = journal.liveWorkFacts(worker);
  if (!facts || attempts.has(facts.attemptId) || !validTimes(facts, worker, now)) return state;
  attempts.add(facts.attemptId);
  const card = cards.get(key);
  if (card) {
   if (!principalWait(journal, worker, card)) return state;
   fields.set(key, { ...facts, waitingOn: "principal" });
  } else if (worker.status === "awaiting-merge") {
   const map = maps.find(m => m.repo === worker.repo && m.root === worker.root);
   if (!map?.autoMerge || !pendingChecks(worker, merges.get(key), now)) return state;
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
