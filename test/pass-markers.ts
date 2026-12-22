import type { IssueComment } from "../src/forge.ts";
import { openPassLedger, passRecord, recordedPasses, type PassPort, type RecordedFix, type RecordedProbe, type RecordedReview, type StaleBase } from "../src/pass-ledger.ts";

type Counts = Pick<RecordedReview, "blockers" | "majors" | "nits" | "settled">;

export const reviewMarker = (round: number, { commitId, blockers, majors, nits, settled }: Counts & { commitId: string }, substrate?: string, carried?: string) =>
 passRecord({ kind: "review", round, sha: commitId, blockers, majors, nits, settled, substrate, carried });
export const probeMarker = (record: RecordedProbe) => passRecord({ kind: "probes", ...record });
export const baseMergeMarker = (sha: string, base: string, stale?: StaleBase, mergedBy?: "ranger") => passRecord({ kind: "base-merge", sha, base, stale, mergedBy });
export const ciFixMarker = (fix: RecordedFix & { reason: string }) => passRecord({ kind: "ci-fix", ...fix });
export const probeFixMarker = (fix: RecordedFix & { failed: string[] }) => passRecord({ kind: "probe-fix", ...fix });
export const finishFixMarker = (fix: RecordedFix) => passRecord({ kind: "finish-fix", ...fix });
export const ciRerunMarker = (rerun: { sha: string; jobs: string[] }) => passRecord({ kind: "ci-rerun", ...rerun });

export const recordedReviews = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).reviews;
export const recordedProbes = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).probes;
export const recordedBaseMerges = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).baseMerges;
export const recordedCiFixes = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).ciFixes;
export const recordedProbeFixes = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).probeFixes;
export const recordedFinishFixes = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).finishFixes;
export const recordedCiReruns = (comments: IssueComment[], machine: string) => recordedPasses(comments, machine).ciReruns;
export const passPortOver = (comments: IssueComment[], landed: (sha: string, head: string) => boolean = () => true): PassPort => ({
 comments: () => Promise.resolve([...comments]),
 post: (body) => {
  comments.push({ id: comments.length + 1, author: "ivy-bot", body });
  return Promise.resolve();
 },
 landed: (sha, head) => Promise.resolve(landed(sha, head)),
});

const budgetAt = (kind: "ci-fix" | "probe-fix") => async (comments: IssueComment[], machine: string, head: string) =>
 (await openPassLedger(passPortOver(comments), { comments, machine, head, reviewRounds: 2 })).fixBudget(kind, head);
export const ciFixStateAt = budgetAt("ci-fix");
export const probeFixStateAt = budgetAt("probe-fix");
