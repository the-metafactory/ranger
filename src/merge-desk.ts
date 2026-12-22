import { hasMergeConflict } from "./forge.ts";
import { parkedReplayRange, replayQueueKey } from "./node-progress.ts";
import { recoveryHold, nodeRecoveryScope } from "./recovery.ts";
import { workerPreflight, type DispatchDeps } from "./node-dependency.ts";
import { startOwnedWorker } from "./node-ownership.ts";
import { implementLane } from "./lanes.ts";
import { recordImplementStart, mapKey } from "./maps.ts";
import { principalLoginForRepo, type RangerConfig, type RangerMapConfig } from "./config.ts";
import { DiscordAnnouncer } from "./announce.ts";
import { renderCard } from "./card-render.ts";
import type { DiscordFile } from "./discord.ts";
import { redactViewsReason, viewsCard, viewsCardMessage, viewsDirectory } from "./views.ts";
import { NEEDS_EYE_LABEL } from "./labels.ts";
import {
 probePassText,
 reviewComment,
 reviewedRoundDetail,
 workerFixableCi,
} from "./implement.ts";
import { gatingFindings, passRecord, recordedPasses, type RecordedProbe, type RecordedReview } from "./pass-ledger.ts";
import type { Journal, WorkerRow, WorkerPatch } from "./journal.ts";
import { evaluateMergeGate, type MergeGateInput, type MergeGateResult } from "./merge-gate.ts";
import type { IssueComment, ChangeRequest, CiFailedRun, CiVerdict, ForgePort, MergeOutcome, RebaseOutcome } from "./forge.ts";
import { parseForgeRef } from "./forge-ref.ts";
import { squashMessage as gitlabSquashMessage } from "./gitlab.ts";
import { lanePort } from "./forge-lanes.ts";
import { ciNotSentBackOutcome, mergeGateFailedOutcome, needsEyeCiRecoveredOutcome } from "./outcomes.ts";
import { journalPark, parkedAs, parkReason, plainPark, type Park, type ParkReason } from "./park-reason.ts";
import { changeRequestLabel, changeRequestNoun, forgeName } from "./forge-text.ts";
import { closingKeywordRefusal, findClosingKeyword, hasCommit, headSha as worktreeHead, isAncestor } from "./git-ops.ts";
import { recordedRebaseFrom } from "./worktree-head.ts";
import { squashTitle } from "./github.ts";
import { parseVerdictBlock, ReviewError } from "./review.ts";

/**
 * The merge desk (design §4/§5, #23): each tick, every implement-lane row
 * waiting on a merge is re-read from GitHub.
 *
 * - merged → spawn run-node, which resumes at the close phase (F2);
 * - closed unmerged → park (a human declined it; never re-proposed);
 * - open → evaluate the merge gate; on a pass, post the one-tap merge card
 *   ONCE (the card's message id is recorded, and a failed post retries next
 *   tick — a PR nobody knows to merge is the failure this guards against);
 *   a hard gate failure parks with a card; pending waits.
 *
 * A PARKED implement-lane PR is watched too, for one event only: the
 * principal merging it anyway (a review-cap park hands good-enough to the
 * principal). The merge resumes the close. One park moves on its own: a park
 * on CI alone (node #104). Once the full gate passes at the live head, the row
 * goes back to awaiting-merge and takes the ordinary merge path. That needs
 * the review and probe certification recorded at that head. A row labelled
 * ranger:needs-eye never takes that path, but its recovery is not silent
 * either (node #521): its CI reason is replaced with the recovered head and
 * the needs-eye hold, it stays parked, and one merge card goes up, posted
 * once. A merge-only move starts no worker session, so the implement lane is
 * never consulted. Anything short of a gate pass leaves it parked quietly,
 * with no new park card.
 *
 * A red CI with a run concluded `failure` is not left to recover by itself
 * (soma #795/#796 sat parked on a deterministic red: their branches trailed a
 * base that broke the check each PR added). The row, awaiting merge or
 * CI-only parked, goes back to run-node like any send-back: it merges the
 * base in if the base moved, else a CI fix pass reads the failed logs. The
 * node gets PASS_LIMITS.ciFix of them. A pass at this head that found nothing to
 * change buys the head one rerun of its failed jobs (node #521), recorded on
 * the change request before the desk parks; a red again at that head parks on
 * CI as before, where a rerun that turns CI green still moves the row on.
 *
 * GitLab under `rebase_merge` and GitHub when `behind` answer
 * `needs-rebase`: once the rest of the gate passes
 * and ranger would merge, it rebases and stops, and the new head is re-gated
 * (a fresh review round, since a review never carries across a rebase). A
 * head move counts as ranger's rebase only when ranger asked for a rebase
 * from the gated head and the adapter confirms the update's provenance;
 * any other move the rebase pass sees parks. A move between passes, after a
 * rebase ranger knew only as pending, is re-gated and held at the card:
 * never auto-merged. The merge is squashed and pinned to the gated head, and a project whose squash
 * option is `never` parks with a card before any write.
 *
 * Who merges: on a map with `autoMerge` (principal, 2026-10-03), ranger
 * merges a gate-passed change itself unless the node is labelled
 * ranger:needs-eye. Everywhere else ranger never merges: approver-bot is
 * unprovisioned (node #6/#16), so the principal merges by hand from the card.
 * The review evidence is read from the bot's own markers on the PR, not the
 * journal (the journal is a cache).
 */

export interface MergeDeskContext extends DispatchDeps {
 now?: () => Date;
 config: RangerConfig;
 journal: Journal;
 map: RangerMapConfig;
 token: string;
 botIdentity: string;
 github?: ForgePort;
 /** Post a message to the map's channel; returns the message id. */
 post?: (content: string, label: string, files?: readonly DiscordFile[], embeds?: readonly { description: string }[]) => Promise<string>;
 /** Spawn a detached run-node (the resume-for-close); returns its PID. */
 spawn?: (nodeId: string, repo: string, root: number, generation: number) => Promise<number | null>;
 sleep?: (ms: number) => Promise<void>;
 conflicts?: "collect" | "skip";
}

const WAITS_FOR_MERGEABILITY_RECOMPUTED_AFTER_BASE_MOVED_MS = [2_000, 4_000, 8_000] as const;

export interface MergeDeskResult {
 cards: string[];
 /** PRs ranger squash-merged itself (autoMerge maps, no needs-eye label). */
 merged: string[];
 resumed: string[];
 parked: string[];
 pending: string[];
 errors: string[];
}

/** One recorded rebase pass (`journal.recordRebase`). */
type RebaseRecord = ReturnType<Journal["listRebases"]>[number];

/** One row's merge attempt: the gated head, its card title, and ranger's rebases (newest first). */
interface MergeAttempt {
 row: WorkerRow;
 pr: ChangeRequest;
 headSha: string;
 cardTitle: string;
 rebases: RebaseRecord[];
 /** Set when the forge asks for a rebase first. */
 rebasePr?: NonNullable<ForgePort["rebasePr"]>;
}

/** The `merged` event, the notice's merge line, and the warning lines, for ranger's own merge. */
function mergedText(merge: Extract<MergeOutcome, { status: "merged" }>, cr: string, headSha: string, base: string): { event: string; how: string; warnings: string[] } {
 const { unsquashed, squashSha } = merge;
 const how = unsquashed !== undefined
  ? "merged (NOT squashed)"
  : squashSha === undefined ? "squash-merged" : `squash-merged as ${squashSha.slice(0, 8)}`;
 return {
  event: `${cr} ${how} by ranger at ${headSha.slice(0, 8)} (no ${NEEDS_EYE_LABEL} label; standing grant 2026-10-03)${unsquashed === undefined ? "" : `: ${unsquashed}`}`.slice(0, 400),
  how,
  warnings: unsquashed === undefined ? [] : [`:warning: Needs your eye: ${unsquashed}. The commits landed unsquashed on \`${base}\`.`],
 };
}

/**
 * Ranger's standing review and passing probe run recorded at exactly
 * `headSha`. A clean round that set aside an older same-head major (node
 * #106) is named in `superseded`: the reviewer may have missed it, so
 * auto-merge holds and the manual card names it for the principal to check.
 */
function headEvidence(
 comments: IssueComment[],
 headSha: string,
 botIdentity: string,
): { last?: RecordedReview; probe?: RecordedProbe; superseded: string | null; latestSha: string | null } {
 const passes = recordedPasses(comments, botIdentity);
 return {
  last: passes.reviewAt(headSha),
  probe: passes.passingProbeAt(headSha),
  superseded: passes.supersededAt(headSha),
  latestSha: passes.reviews.at(-1)?.sha ?? null,
 };
}

/** The forge port for a map, made per pass so a GitLab read gate runs fresh (`lanePort`). */
export function deskPort(config: RangerConfig, map: RangerMapConfig): ForgePort {
 return lanePort(config, map.repo);
}

/**
 * How many rebase requests ranger sends from one head, and how many passes it
 * spends on a rebase from that head (requests plus waits on a running one),
 * before it escalates: a forge that keeps answering `needs-rebase` at a head
 * no rebase moves, or a rebase that never finishes, would otherwise hold the
 * row forever.
 */
const MAX_REBASE_REQUESTS_AT_HEAD = 3;
const MAX_REBASE_PASSES_AT_HEAD = 10;

/** The `rebased` event's prose; the SHAs are the journal's (`recordRebase`). */
function rebasedNote(rebase: Extract<RebaseOutcome, { status: "head-moved" | "pending" }>, repo: string, iid: number, base: string): string {
 const cr = changeRequestLabel(repo, iid);
 if (rebase.status === "head-moved") return `${cr} rebased onto ${base} (ranger asked for it, and the forge confirms the update at the new head); it is re-gated there`;
 return rebase.requested
  ? `ranger asked for a rebase of ${cr} onto ${base}; the head has not moved yet (${rebase.reason})`
  : `ranger waited on a running rebase of ${cr} onto ${base}; the head has not moved yet (${rebase.reason})`;
}

/**
 * The reviewed head ranger asked the forge to rebase away from, when that
 * explains a head with no review: ranger's latest rebase pass started at the
 * latest review's head, ranger requested a rebase from that head, and the
 * head has moved. `seen` when ranger saw it land at the current head and
 * confirmed it (`rebaseStep` records `to` only then); unseen when ranger knew
 * it only as pending (it outlasted the wait and landed between passes, or
 * someone else pushed in that window). Null otherwise: a head past ranger's
 * observed rebase head, or after a rebase ranger never asked for, gets no
 * attribution and fails `review-clean` (it parks).
 */
function rebaseOfLatestReview(
 rebases: RebaseRecord[],
 latestReviewSha: string | null,
 headSha: string,
): { from: string; seen: boolean } | null {
 const latest = rebases[0];
 if (latest === undefined || latest.from !== latestReviewSha || latest.from === headSha) return null;
 if (!rebases.some((r) => r.from === latest.from && r.requested)) return null;
 if (latest.to === headSha) return { from: latest.from, seen: true };
 return latest.to === null ? { from: latest.from, seen: false } : null;
}

/**
 * Why auto-merge is held after a rebase ranger did not see land, or null:
 * the latest rebase is still pending in the journal and the head has moved
 * from where it started. Nothing ranger reads tells that landing from
 * another push, so whatever head follows ends at the merge card. Stateless:
 * the journal's latest rebase decides, every pass.
 */
function unseenRebaseHold(latest: RebaseRecord | undefined, headSha: string): string | null {
 if (latest === undefined || latest.to !== null || latest.from === headSha) return null;
 return `the head moved from ${latest.from.slice(0, 8)} after ranger asked for a rebase, and ranger did not see the rebase land`;
}

/**
 * Why a ready change request goes back to run-node, or null when it does not.
 * One cause per check, in priority order.
 */
function sendBackReason(
 repo: string,
 pr: ChangeRequest,
 base: string,
 evidence: { last: RecordedReview | undefined; missingProbes: boolean; rebased: { from: string; seen: boolean } | null },
): string | null {
 const { last, missingProbes, rebased } = evidence;
 const head = pr.headSha.slice(0, 8);
 const cr = changeRequestLabel(repo, pr.iid);
 if (last !== undefined && gatingFindings(last) > 0) {
  return `sage round ${last.round} at ${head} has ${last.blockers} blocker(s) and ${last.majors} major(s) to rework`;
 }
 if (last !== undefined && pr.mergeState === "conflict") return `${cr} conflicts with ${base} at ${head}`;
 if (rebased?.seen === true) return `ranger rebased ${cr} from ${rebased.from.slice(0, 8)}; the new head ${head} has no review yet`;
 if (rebased?.seen === false) {
  return `the head of ${cr} moved from ${rebased.from.slice(0, 8)} to ${head} after ranger asked for a rebase, unseen; the new head has no review yet, and auto-merge is held on it`;
 }
 if (missingProbes) return `no passing probe run at ${head}`;
 return null;
}

function advisoryLine(advisory: readonly string[] | undefined): string[] {
 return advisory === undefined || advisory.length === 0
  ? []
  : [`Advisory check run(s) did not pass: ${advisory.join(", ")}; they do not gate the merge.`];
}

function gateInput(map: RangerMapConfig, pr: ChangeRequest, ci: CiVerdict, last?: RecordedReview, probe?: RecordedProbe): MergeGateInput {
 return {
  pr,
  ci,
  expectedBase: map.base,
  verdictSha: last?.sha ?? null,
  verdictBlockers: last?.blockers ?? null,
  verdictMajors: last === undefined ? null : last.majors - (last.settled ?? 0),
  probesRequired: map.commands.probe !== undefined,
  probePassedSha: probe?.sha ?? null,
 };
}

/**
 * The desk's merge gate for one PR, read live: CI, mergeability, base, and
 * ranger's review and probe run at the live head. `ranger merge-gate` runs
 * it for the dashboard, so a dashboard merge of an awaiting-merge row passes
 * the same gate the desk holds a merge card behind. Reads only.
 */
export async function mergeGateNow(
 github: ForgePort,
 map: RangerMapConfig,
 prNumber: number,
 token: string,
 botIdentity: string,
): Promise<MergeGateResult> {
 const pr = await github.getPr(map.repo, prNumber, token);
 if (pr.state !== "open") return evaluateMergeGate(gateInput(map, pr, { state: "pending", reason: "not read" }));
 const { last, probe } = headEvidence(await github.listComments(map.repo, prNumber, token), pr.headSha, botIdentity);
 return evaluateMergeGate(gateInput(map, pr, await github.ciVerdictFor(map.repo, pr.headSha, token, "merge", map.advisoryChecks), last, probe));
}

export type OperatorReviewOutcome =
 | { recorded: { round: number; sha: string; blockers: number; majors: number } }
 | { refused: string };

/**
 * Record a sage review the operator ran outside ranger as ranger's next
 * review round, so the merge gate reads it. `sageOutput` is the stdout of
 * `sage review <pr> --post --emit-verdict-block`: its verdict block carries
 * the reviewed commit and the counts. Ranger posts the round marker under its
 * machine account, journals it and records it on the row, as it does for its
 * own round. The block is the operator's attestation: ranger does not check
 * that sage posted it. Refused, with nothing posted, unless the change request
 * is open and the block names its live head.
 */
export async function recordOperatorReview(args: {
 github: ForgePort;
 journal: Journal;
 map: RangerMapConfig;
 nodeId: string;
 prNumber: number;
 sageOutput: string;
 token: string;
 botIdentity: string;
}): Promise<OperatorReviewOutcome> {
 const { github, journal, map, nodeId, prNumber, token } = args;
 let verdict;
 try {
  verdict = parseVerdictBlock(args.sageOutput);
 } catch (error) {
  if (error instanceof ReviewError) return { refused: error.message };
  throw error;
 }
 const cr = changeRequestLabel(map.repo, prNumber);
 const pr = await github.getPr(map.repo, prNumber, token);
 if (pr.state !== "open") return { refused: `${cr} is ${pr.state}` };
 if (verdict.commitId !== pr.headSha) {
  return { refused: `sage read ${verdict.commitId.slice(0, 8)}, but ${cr}'s live head is ${pr.headSha.slice(0, 8)}` };
 }
 const round = recordedPasses(await github.listComments(map.repo, prNumber, token), args.botIdentity).rounds + 1;
 await github.postComment(map.repo, prNumber, reviewComment(round, verdict), token);
 journal.recordEvent("reviewed", {
  nodeId,
  repo: map.repo,
  detail: `${reviewedRoundDetail(round, verdict)}, attested by the operator from sage's verdict block`,
 });
 journal.updateWorker(nodeId, map.repo, { reviewRound: round, verdictSha: verdict.commitId, verdictBlockers: verdict.blockers });
 return { recorded: { round, sha: verdict.commitId, blockers: verdict.blockers, majors: verdict.majors } };
}

/**
 * Rows the desk watches: awaiting a merge, or parked or failed with a PR the
 * principal may still merge. A failed row moves on the merge alone
 * (2026-10-13: myelin #324 failed, the principal merged its PR, and with the
 * queued resume dropped as "PR is merged" nothing ran the close).
 */
export function watchedByMergeDesk(w: WorkerRow): boolean {
 return (
  w.status === "awaiting-merge" ||
  ((w.status === "parked" || w.status === "failed") && w.lane === "implement" && w.prNumber !== null && !closeRefused(w))
 );
}

/**
 * A row whose close already ran on its merge and stopped for a reason a
 * re-run repeats: a probe outside the probe tree, a probe that fails, no CI
 * to cite. The desk leaves it be; only an operator resume re-runs the close
 * (2026-10-13: soma #795 and #796 and reflex #35 re-ran their closes, and
 * soma's test suite, every tick). A close stopped by a transient forge error
 * is still re-run on the next tick.
 */
export function closeRefused(w: WorkerRow): boolean {
 return (w.status === "parked" || w.status === "failed") && w.phase === "close";
}

/**
 * A row the merge desk parked on CI alone, in its awaiting-merge phase (node
 * #104), including one whose CI recovered into the needs-eye hold (node #521):
 * that row is watched at the live head too, so a red or a moved head is read
 * there rather than going unnoticed.
 */
export function ciOnlyPark(w: WorkerRow): boolean {
 const reason = parkReason(w);
 return (
  w.status === "parked" &&
  w.lane === "implement" &&
  w.phase === "awaiting-merge" &&
  (failedOnCi(reason) || reason.kind === "ci-recovered")
 );
}

const failedOnCi = (reason: ParkReason): boolean => reason.kind === "merge-gate" && reason.check === "ci-green";

const gatePark = (gate: { check: string; reason: string }): Park =>
 ({ sentence: mergeGateFailedOutcome(gate), reason: { kind: "merge-gate", check: gate.check } });

export async function runMergeDesk(ctx: MergeDeskContext): Promise<MergeDeskResult> {
 const { journal, map, token, botIdentity } = ctx;
 const github = ctx.github ?? deskPort(ctx.config, map);
 const repo = map.repo;
 const result: MergeDeskResult = { cards: [], merged: [], resumed: [], parked: [], pending: [], errors: [] };
 const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
 let announcer: DiscordAnnouncer | undefined;
 const post =
  ctx.post ??
  ((content: string, label: string, files?: readonly DiscordFile[], embeds?: readonly { description: string }[]) =>
   (announcer ??= DiscordAnnouncer.fromMap(map)).post(content, label, files, embeds));

 const waiting = journal
  .listWorkers(repo, map.root)
  .filter(watchedByMergeDesk);

 // The project's squash policy, read once per pass and only when ranger would
 // merge; a failed read is not kept, so a later row reads it again.
 let squashPolicy: Promise<string | null> | undefined;
 const squashRefusal = (): Promise<string | null> => {
  if (github.squashRefusal === undefined) return Promise.resolve(null);
  squashPolicy ??= github.squashRefusal(repo, token).catch((error: unknown) => {
   squashPolicy = undefined;
   throw error;
  });
  return squashPolicy;
 };

 for (const row of waiting) {
  try {
   await progress(row);
  } catch (error) {
   result.errors.push(
    `#${row.nodeId}: ${error instanceof Error ? error.message : String(error)}`,
   );
  }
 }
 return result;

 function writeOwned(row: WorkerRow, patch: WorkerPatch): void {
  journal.forWorker(row.nodeId, repo, row.generation).updateWorker(row.nodeId, repo, patch);
 }

 function startDeskWorker(row: WorkerRow, patch: WorkerPatch): Promise<number | null> {
  return startOwnedWorker({ journal, row, status: "running", patch, now: ctx.now?.(),
   preflight: () => workerPreflight({ ...row, ...patch }, map, ctx),
   spawn: generation => ctx.spawn?.(row.nodeId, repo, row.root, generation) ?? Promise.resolve(null) });
 }

 function recordPark(row: WorkerRow, parked: Park): void {
  const kept = journalPark(parked);
  writeOwned(row, { status: "parked", finishedAt: new Date().toISOString(), park: kept });
  journal.recordEvent("parked", { nodeId: row.nodeId, repo, detail: kept.sentence });
  result.parked.push(row.nodeId);
 }

 async function park(row: WorkerRow, parked: Park, title: string): Promise<void> {
  recordPark(row, parked);
  try {
   await post(
    renderCard({
     emoji: "⏸️",
     status: "parked",
     nodeId: row.nodeId,
     title,
     meta: [`map: ${mapKey(map)}`, row.prNumber === null ? null : changeRequestLabel(repo, row.prNumber)],
     body: parked.sentence,
    }),
    `park card for #${row.nodeId}`,
   );
  } catch {
   /* the parked row and its event are the durable record */
  }
 }

 async function withdrawCard(row: WorkerRow, title: string, lines: string[]): Promise<boolean> {
  if (row.mergeMessageId === null) return true;
  try {
   await post(
    renderCard({
     emoji: "↩️",
     status: "merge card withdrawn",
     nodeId: row.nodeId,
     title,
     meta: [`map: ${mapKey(map)}`],
     lines,
    }),
    `merge card withdrawal for #${row.nodeId}`,
   );
  } catch {
   result.errors.push(`#${row.nodeId}: could not post the card withdrawal — retrying next tick`);
   return false;
  }
  writeOwned(row, { mergeMessageId: null });
  return true;
 }

 async function reparkIfRecovered(row: WorkerRow, parked: Park, title: string): Promise<void> {
  if (parkReason(row).kind !== "ci-recovered") return;
  if (row.mergeMessageId === null) {
   await park(row, parked, title);
   return;
  }
  const cr = row.prNumber === null ? `node ${row.nodeId}` : changeRequestLabel(repo, row.prNumber);
  const watchedAgain = failedOnCi(parked.reason);
  const held = watchedAgain
   ? `${cr} stays parked on its merge gate; ranger re-reads the gate every tick and posts a new merge card once it passes.`
   : `${cr} stays parked; resume it when you want it reworked, or merge it by hand.`;
  if (!(await withdrawCard(row, title, [`Do not merge yet: the CI recovery at this head no longer holds. ${parked.sentence}.`, held]))) return;
  recordPark(row, parked);
 }

 /**
  * Send a ready (or CI-parked) change request back to run-node, which
  * resumes in the review phase: a fix pass and a new round, only the probe
  * step, a base merge pass and a new round, or a CI fix pass. A posted merge
  * card is withdrawn first, so a stale "merge needed" never stands.
  */
 async function sendBack(row: WorkerRow, why: string, title: string, noCiHead?: string, enqueue = false): Promise<void> {
  if (ctx.spawn === undefined || row.prNumber === null) return;
  const cr = changeRequestLabel(repo, row.prNumber);
  const withdrawn = await withdrawCard(row, title, [
   `Do not merge yet: ${why}. Ranger reworks it; a new merge card follows when the ${changeRequestNoun(repo)} is clean.`,
  ]);
  if (!withdrawn) return;
  // A send-back starts a worker session (a fix, CI fix or base merge pass, or
  // probes): it waits for the implement lane like any other start. The stale
  // card is already gone.
  const lane = implementLane(map);
  if (enqueue) {
   journal.enqueueResume({ repo, root: map.root, nodeId: row.nodeId, lane, reason: "merge-conflict" }, ctx.now?.() ?? new Date());
   return;
  }
  const holder = journal.laneHolder(lane, { nodeId: row.nodeId, repo });
  if (holder !== null) {
   result.pending.push(row.nodeId);
   journal.recordEvent("sweep", {
    nodeId: row.nodeId,
    repo,
    detail: `${cr}: ${why} — waiting for the ${lane} implement lane (held by #${holder.nodeId}, ${mapKey(holder)})`,
   });
   return;
  }
  const pid = await startDeskWorker(row, { phase: "review", outcome: null });
  if (pid === null) {
   result.errors.push(`#${row.nodeId}: ${why}, but run-node did not spawn — retrying next tick`);
   return;
  }
  // A CI-only park's outcome goes with it: the row is running again.

  recordImplementStart(journal, map);
  // Run-node reads this to merge the base in however little the head trails it.
  if (noCiHead !== undefined) journal.recordCiAbsent({ nodeId: row.nodeId, repo, head: noCiHead, step: "sent-back", note: `${cr}: ${why}` });
  journal.recordEvent("sweep", {
   nodeId: row.nodeId,
   repo,
   detail: `${cr}: ${why} — run-node resumes (pid ${pid})`,
  });
  result.resumed.push(row.nodeId);
 }

 async function rerunRedHead(
  row: WorkerRow,
  pr: ChangeRequest,
  comments: IssueComment[],
  ci: Extract<CiVerdict, { state: "red" | "pending" }> & { failed: CiFailedRun[] },
 ): Promise<"requested" | "already" | "unavailable"> {
  const head = pr.headSha;
  const cr = changeRequestLabel(repo, pr.iid);
  if (recordedPasses(comments, botIdentity).ciReruns.some((r) => r.sha === head)) return "already";
  if (github.rerunFailedJobs === undefined) return "unavailable";
  const failed = ci.failed.filter((run) => run.conclusion === "failure" && run.advisory !== true);
  if (failed.length === 0) return "unavailable";
  let jobs: number;
  try {
   jobs = await github.rerunFailedJobs(repo, failed, token);
  } catch (error) {
   journal.recordEvent("sweep", {
    nodeId: row.nodeId,
    repo,
    detail: `${cr}: the one rerun of the failed jobs at ${head.slice(0, 8)} was refused (${redactViewsReason(String(error), process.env).slice(-300)}), so the red parks as before`.slice(0, 400),
   });
   return "unavailable";
  }
  try {
   await github.postComment(repo, pr.iid, passRecord({ kind: "ci-rerun", sha: head, jobs: failed.map((run) => run.name) }), token);
  } catch (error) {
   result.errors.push(`#${row.nodeId}: reran ${jobs} job(s) at ${head.slice(0, 8)}, but the rerun record on ${cr} did not post (${redactViewsReason(String(error), process.env).slice(-200)}) — a second rerun may be asked for next tick`);
  }
  journal.recordEvent("sweep", {
   nodeId: row.nodeId,
   repo,
   detail: `${cr}: a CI fix pass at ${head.slice(0, 8)} found nothing to change, so ranger asked the CI to rerun ${jobs} failed job(s) once — it waits on CI, and a red again at this head parks`.slice(0, 400),
  });
  return "requested";
 }

 /**
  * Ranger's own merge of a gate-passed change at `headSha`: refuse an
  * unsquashable project, rebase when the forge asks (and stop there: the new
  * head is re-gated on a later pass, never merged in this one), else merge.
  * Parks and pending rows are recorded here, and null returned; the merged
  * path is the caller's.
  */
 async function autoMerge(attempt: MergeAttempt): Promise<Extract<MergeOutcome, { status: "merged" }> | null> {
  const { row, pr, headSha, cardTitle, rebasePr } = attempt;
  // The live title and description are editable after the change request
  // opened, and neither edit moves the gated head: guard the squash message
  // ranger would write and the description the forge reads at merge (node #128).
  const forge = parseForgeRef(repo).forge;
  const cr = changeRequestLabel(repo, pr.iid);
  const titleHit = findClosingKeyword(forge === "gitlab" ? gitlabSquashMessage(pr.title, pr.iid) : squashTitle(pr.title, pr.iid), forge);
  if (titleHit !== null) {
   await park(row, plainPark(`${closingKeywordRefusal(forge, "the squash commit message", titleHit)}; retitle ${cr} and merge it by hand`), cardTitle);
   return null;
  }
  const bodyHit = findClosingKeyword(pr.body, forge);
  if (bodyHit !== null) {
   await park(row, plainPark(`${closingKeywordRefusal(forge, `the ${cr} description`, bodyHit)}; edit the description and merge it by hand`), cardTitle);
   return null;
  }
  // Ranger merges only squashed: a project that forbids it escalates before any write.
  const refusal = await squashRefusal();
  if (refusal !== null) {
   await park(row, plainPark(`${refusal}. Merge it by hand, or allow squash on the project.`), cardTitle);
   return null;
  }
  if (rebasePr !== undefined) {
   await rebaseStep(attempt, rebasePr);
   return null;
  }
  const merge = await github.mergePr(repo, pr.iid, headSha, pr.title, token);
  if (merge.status === "head-moved") {
   journal.recordEvent("sweep", { nodeId: row.nodeId, repo, detail: `${changeRequestLabel(repo, pr.iid)}: nothing merged, ${merge.reason}; re-gating the new head` });
   result.pending.push(row.nodeId);
   return null;
  }
  if (merge.status === "not-mergeable") {
   await park(row, plainPark(merge.reason), cardTitle);
   return null;
  }
  return merge;
 }

 /**
  * One rebase pass on a change the forge asks to rebase: park once the bound
  * from this head is spent, else request (or wait on) the rebase and record
  * it. The row stays pending or parks; nothing merges in this pass. A head
  * move is recorded as ranger's rebase (`to`) only when the forge confirmed
  * it and ranger asked for a rebase from this head, in this pass or an
  * earlier one; any other move this pass sees parks.
  */
 async function rebaseStep(
  { row, pr, headSha, cardTitle, rebases }: MergeAttempt,
  rebasePr: NonNullable<ForgePort["rebasePr"]>,
 ): Promise<void> {
  const cr = changeRequestLabel(repo, pr.iid);
  if (row.worktree !== null) {
   const here = await worktreeHead(row.worktree);
   if (!await hasCommit(row.worktree, headSha)) {
    const why = `rebase skipped: ${cr}'s head (${headSha.slice(0, 8)}) is not available locally; the implement lane fetches it before reconciling the worktree`;
    journal.recordEvent("sweep", { nodeId: row.nodeId, repo, detail: `${cr}: ${why}` });
    await sendBack(row, why, cardTitle);
    return;
   }
   if (!await isAncestor(row.worktree, here, headSha)) {
    const from = await recordedRebaseFrom({ worktree: row.worktree, here, prHead: headSha, rebases });
    if (here !== from) {
     const why = `rebase skipped: the worktree (${here.slice(0, 8)}) holds unpushed commits ${cr}'s head (${headSha.slice(0, 8)}) does not contain; the implement lane tests and pushes them first`;
     journal.recordEvent("sweep", { nodeId: row.nodeId, repo, detail: `${cr}: ${why}` });
     await sendBack(row, why, cardTitle);
     return;
    }
   }
  }
  const passes = rebases.filter((r) => r.from === headSha);
  const asked = passes.filter((r) => r.requested).length;
  if (asked >= MAX_REBASE_REQUESTS_AT_HEAD || passes.length >= MAX_REBASE_PASSES_AT_HEAD) {
   const at = `ranger requested a rebase of ${cr} from ${headSha.slice(0, 8)} ${asked} time(s) over ${passes.length} pass(es)`;
   const cause = asked >= MAX_REBASE_REQUESTS_AT_HEAD
    ? "and the forge still asks for a rebase at that head"
    : "and the rebase the forge started has not landed";
   // The latest pass's note carries the forge's own text (a stale merge_error, say).
   const last = passes[0]?.note ? ` Last pass: ${passes[0].note}` : "";
   await park(row, plainPark(`${at}, ${cause}. Rebase it by hand onto ${map.base}, then merge it.${last}`), cardTitle);
   return;
  }
  const rebase = await rebasePr(repo, pr.iid, headSha, token);
  if (rebase.status === "not-mergeable") {
   await park(row, plainPark(rebase.reason), cardTitle);
   return;
  }
  if (rebase.status === "unconfirmed") {
   await park(row, plainPark(`${rebase.reason}. Ranger does not take the moved head for its rebase; review the new head, then merge it by hand.`), cardTitle);
   return;
  }
  if (rebase.status === "head-moved" && !rebase.requested && asked === 0) {
   await park(row, plainPark(`a rebase ranger did not ask for moved the head of ${cr} from ${headSha.slice(0, 8)} to ${rebase.headSha.slice(0, 8)}; ranger does not take it for its own. Review the new head, then merge it by hand.`), cardTitle);
   return;
  }
  journal.recordRebase({
   nodeId: row.nodeId, repo, from: headSha, to: rebase.status === "head-moved" ? rebase.headSha : null, requested: rebase.requested,
   note: rebasedNote(rebase, repo, pr.iid, map.base),
  });
  result.pending.push(row.nodeId);
 }

 /**
  * A ready head that no CI ran on at all (2026-10-13: reflex #43's head
  * predated the repo's CI workflow, and GitHub starts a pull_request run only
  * on a push). Seen first; after `noCiGraceMin` it goes back to run-node,
  * whose base merge pass merges any commit the head lacks and pushes, which
  * starts CI. A head that still has none after that, level with its base or
  * out of base merge passes, is surfaced to the principal once, then waits.
  * Returns the send-back reason when one is due, else null.
  */
 async function noCiStep(row: WorkerRow, pr: ChangeRequest, title: string): Promise<string | null> {
  const head = pr.headSha.slice(0, 8);
  const cr = changeRequestLabel(repo, pr.iid);
  const grace = ctx.config.workers.noCiGraceMin;
  const steps = journal.listCiAbsent(repo, row.nodeId).filter((s) => s.head === pr.headSha);
  const seen = steps.find((s) => s.step === "seen");
  if (seen === undefined) {
   journal.recordCiAbsent({ nodeId: row.nodeId, repo, head: pr.headSha, step: "seen", note: `no check run on ${cr} at ${head}; sent back after ${grace} min if none starts` });
   return null;
  }
  if (Date.now() - Date.parse(seen.at) < grace * 60_000) return null;
  if (steps.some((s) => s.step === "surfaced")) return null;
  if (!steps.some((s) => s.step === "sent-back")) return `no CI ran on ${cr} at ${head} for ${grace} min; a base merge pass pushes a head CI runs on`;
  try {
   await post(
    renderCard({
     emoji: "⚠️",
     status: "no CI",
     nodeId: row.nodeId,
     title,
     meta: [`map: ${mapKey(map)}`],
     lines: [
      `No check run started on ${cr} at \`${head}\`, and the base merge pass ranger sent it back for pushed no new head (the branch is level with \`${map.base}\`, or its base merge passes are spent).`,
      `Does the repo run CI on ${changeRequestNoun(repo)}s? Push to the branch to start one, or merge it by hand. Ranger waits on CI and will not send it back again.`,
     ],
    }),
    `no-CI card for #${row.nodeId}`,
   );
  } catch {
   result.errors.push(`#${row.nodeId}: could not post the no-CI card — retrying next tick`);
   return null;
  }
  journal.recordCiAbsent({ nodeId: row.nodeId, repo, head: pr.headSha, step: "surfaced", note: `still no check run on ${cr} at ${head} after its send-back; the principal was told` });
  return null;
 }

 /**
  * Why a ready change request goes back to run-node: sendBackReason's cause,
  * else a head no CI ran on (noCiStep). That one is asked only of a row that
  * is no CI-only park, nothing else sends back, and whose gate would wait on
  * CI alone; its CI read is returned for the gate to reuse.
  */
 async function sendBackFor(
  row: WorkerRow,
  pr: ChangeRequest,
  title: string,
  at: { reason: string | null; ciPark: boolean; last: RecordedReview | undefined; probe: RecordedProbe | undefined },
 ): Promise<{ why: string | null; ci?: CiVerdict; noCi: boolean }> {
  if (at.reason !== null || at.ciPark) return { why: at.reason, noCi: false };
  const ci = await github.ciVerdictFor(repo, pr.headSha, token, "merge", map.advisoryChecks);
  // As the gate below reads it: a rebase the forge asks for waits on the rest of the gate.
  const gated = pr.mergeState === "needs-rebase" && github.rebasePr !== undefined ? { ...pr, mergeState: "mergeable" as const } : pr;
  const waits = evaluateMergeGate(gateInput(map, gated, ci, at.last, at.probe));
  if (ci.state !== "pending" || ci.noRuns !== true || waits.status !== "pending" || waits.check !== "ci-green") {
   return { why: null, ci, noCi: false };
  }
  const why = await noCiStep(row, pr, title);
  return { why, ci, noCi: why !== null };
 }

 async function progress(row: WorkerRow): Promise<void> {
  if (row.prNumber === null) {
   await park(row, plainPark(`awaiting merge with no ${changeRequestNoun(repo)} recorded — journal and ${forgeName(repo)} disagree`), `node ${row.nodeId}`);
   return;
  }
  let pr = await github.getPr(repo, row.prNumber, token);
  for (const ms of ctx.conflicts === "collect" ? [] : WAITS_FOR_MERGEABILITY_RECOMPUTED_AFTER_BASE_MOVED_MS) {
   if (pr.state !== "open" || pr.mergeabilityComputing !== true) break;
   await sleep(ms);
   pr = await github.getPr(repo, row.prNumber, token);
  }
  if (ctx.conflicts === "collect") {
   if (row.status === "awaiting-merge" && hasMergeConflict(pr)) {
    await sendBack(row, `${changeRequestLabel(repo, pr.iid)} conflicts with ${map.base}`, changeRequestLabel(repo, pr.iid), undefined, true);
   }
   return;
  }
  if (ctx.conflicts === "skip" && hasMergeConflict(pr)) return;
  const cr = changeRequestLabel(repo, pr.iid);
  const title = pr.webUrl.length > 0 ? `${cr} ${pr.webUrl}` : cr;

  if (pr.state === "merged") {
   if (ctx.spawn === undefined) {
    result.pending.push(row.nodeId);
    return;
   }
   // Another desk pass (the tick's, or the dashboard's `merge-desk` after a
   // merge) may have started the close while the PR was read: read the row
   // again, so one merge spawns one close.
   const now = journal.getWorker(row.nodeId, repo);
   if (now === null || !watchedByMergeDesk(now)) return;
   // The resume-for-close: no LLM session, so it neither counts an attempt
   // nor touches the dead-man counter.
   const pid = await startDeskWorker(now, { phase: "close" });
   if (pid === null) {
    result.errors.push(`#${row.nodeId}: merged, but the close run-node did not spawn — retrying next tick`);
    return;
   }

   journal.recordEvent("sweep", {
    nodeId: row.nodeId,
    repo,
    detail: `${cr} merged — resuming at the close phase (pid ${pid})`,
   });
   result.resumed.push(row.nodeId);
   return;
  }

  // A parked row moves only on a merge, or (a CI-only park) on CI recovering;
  // a failed row only on a merge.
  if (row.status === "failed") return;
  const ciPark = row.status === "parked" && ciOnlyPark(row);
  if (row.status === "parked" && !ciPark) {
   if (ctx.spawn === undefined || !github.operatorPushRefusal || !principalLoginForRepo(ctx.config, repo) || map.walk !== "full" ||
    journal.isPaused() || map.skip.includes(row.nodeId) || (map.nodes !== undefined && !map.nodes.includes(row.nodeId)) ||
    journal.hasVeto(row.nodeId, repo) || recoveryHold(journal, nodeRecoveryScope(repo, row.nodeId), ctx.now?.()) !== null) return;
   const range = parkedReplayRange(journal, row, pr);
   const key = replayQueueKey(repo, row.nodeId);
   if (range === null || journal.getHealth(key) === range) return;
   journal.recoveryTransaction({ repo, nodeId: row.nodeId, generation: row.generation }, () => {
    const current = journal.getWorker(row.nodeId, repo);
    if (current === null || parkedReplayRange(journal, current, pr) !== range || journal.getResume(repo, row.nodeId) !== null || journal.getHealth(key) === range) return;
    journal.setHealth(key, range);
    journal.enqueueResume({ repo, root: map.root, nodeId: row.nodeId, lane: implementLane(map), reason: "checkpoint-replay" }, ctx.now?.());
   });
   return;
  }

  if (pr.state === "closed") {
   const declined = plainPark(`${cr} was closed without merging — declined; ranger will not reopen or re-propose it`);
   if (ciPark) await reparkIfRecovered(row, declined, title);
   else await park(row, declined, title);
   return;
  }

  const comments = await github.listComments(repo, pr.iid, token);
  const { last, probe, superseded, latestSha } = headEvidence(comments, pr.headSha, botIdentity);
  const probesRequired = map.commands.probe !== undefined;

  // Send a ready PR back to run-node when the rules it went ready under no
  // longer hold at its head: the review there still carries gating findings
  // (majors started gating after the PR went ready), the map now has a
  // probe tier with no passing run recorded, or the base moved and the PR
  // now conflicts with it (GitHub runs no CI on it then, seelite #692).
  // run-node resumes in the review phase: a fix pass and a new round, only
  // the probe step, or a base merge pass and a new round. The round cap, a
  // failing probe run and a conflict that outlasts its merge passes still
  // park it there. A posted merge card is withdrawn first, so a stale
  // "merge needed" never stands.
  const missingProbes = probesRequired && probe === undefined && last !== undefined;
  // Ranger updated the reviewed head (the forge asked for needs-rebase): the
  // new head has no review, so it is re-gated by a fresh round, not parked.
  // The review never carries across the rebase: the gate binds to its head.
  // A landing ranger did not see is re-gated too, but never auto-merged.
  // Ranger's recorded rebases, newest first, read once for this row.
  const rebases = journal.listRebases(repo, row.nodeId);
  const rebased = last === undefined ? rebaseOfLatestReview(rebases, latestSha, pr.headSha) : null;
  const reason = sendBackReason(repo, pr, map.base, { last, missingProbes, rebased });
  // A send-back is a worker session; a CI-only park starts one only for its red CI, below.
  if (ciPark && reason !== null) {
   await reparkIfRecovered(row, plainPark(reason), title);
   return;
  }
  const { why, ci, noCi } = await sendBackFor(row, pr, title, { reason, ciPark, last, probe });
  if (why !== null && ctx.spawn !== undefined) {
   await sendBack(row, why, title, noCi ? pr.headSha : undefined);
   return;
  }
  // A forge that asks for a branch update is gated on
  // everything else first: ranger rebases only a change it would merge.
  const rebasePr = pr.mergeState === "needs-rebase" ? github.rebasePr?.bind(github) : undefined;
  const needsRebase = rebasePr !== undefined;
  const gated = needsRebase ? { ...pr, mergeState: "mergeable" as const } : pr;
  const verdict = ci ?? await github.ciVerdictFor(repo, pr.headSha, token, "merge", map.advisoryChecks);
  const gate = evaluateMergeGate(gateInput(map, gated, verdict, last, probe));

  // A red CI a worker may fix goes back to run-node while the node has CI fix
  // passes left and none already found nothing at this head; else it parks
  // on CI (a CI-only park stays parked, quietly).
  if (gate.status === "fail" && gate.check === "ci-green" && workerFixableCi(verdict) && ctx.spawn !== undefined) {
   const { used, left, foundNothing } = recordedPasses(comments, botIdentity).ciFixAt(pr.headSha);
   if (!foundNothing && left > 0) {
    await sendBack(row, `CI is red at ${pr.headSha.slice(0, 8)} (${gate.reason})`, title);
    return;
   }
   const reran = foundNothing ? await rerunRedHead(row, pr, comments, verdict) : "unavailable";
   const waitingOnRerun = reran === "requested";
   const parked: Park = { ...gatePark(gate), sentence: ciNotSentBackOutcome({
    reason: gate.reason,
    head: pr.headSha,
    ...(foundNothing ? (waitingOnRerun ? { waiting: true } : { reran: reran === "already" }) : { spent: used }),
   }) };
   if (waitingOnRerun) {
    if (ciPark) await reparkIfRecovered(row, parked, title);
    return;
   }
   if (ciPark) await reparkIfRecovered(row, parked, title);
   else await park(row, parked, title);
   return;
  }
  // A CI-only park stays parked, quietly, until the whole gate passes.
  if (ciPark && gate.status === "pending") return;
  if (ciPark && gate.status === "fail") {
   await reparkIfRecovered(row, gatePark(gate), title);
   return;
  }
  if (gate.status === "pending") {
   result.pending.push(row.nodeId);
   return;
  }
  if (gate.status === "fail") {
   await park(row, gatePark(gate), title);
   return;
  }
  const carded = !ciPark && row.mergeMessageId !== null;
  if (carded && !map.autoMerge) return;

  // Auto-merge (principal, 2026-10-03): on a map that opts in, ranger
  // squash-merges the gate-passed PR itself, pinned to the gated head, unless
  // the node is labelled ranger:needs-eye. The close follows on this tick.
  // A CI-only park always reads the labels: needs-eye keeps it parked and cards it (node #521).
  let needsEye = false;
  if (ciPark || map.autoMerge || map.commands.views) {
   try {
    needsEye = (await github.issueLabels(repo, Number(row.nodeId), token)).includes(NEEDS_EYE_LABEL);
   } catch (error) {
    if (ciPark || map.autoMerge) throw error;
    // On manual maps labels only select evidence; an outage must not suppress the card.
    journal.recordEvent("merge-card", {
     nodeId: row.nodeId, repo,
     detail: `label lookup failed (informational): ${redactViewsReason(String(error), process.env).slice(-500)}`,
    });
   }
  }
  if (ciPark) {
   if (needsEye) {
    const recovered: Park = { sentence: needsEyeCiRecoveredOutcome({ head: gate.headSha }), reason: { kind: "ci-recovered" } };
    if (!parkedAs(row, recovered)) {
     writeOwned(row, { park: recovered });
     journal.recordEvent("sweep", {
      nodeId: row.nodeId,
      repo,
      detail: `${cr}: CI recovered at ${gate.headSha.slice(0, 8)}, the gate passes there — labelled ${NEEDS_EYE_LABEL}, so it stays parked and one merge card goes up`,
     });
    }
   } else {
    writeOwned(row, { status: "awaiting-merge", finishedAt: null, outcome: null });
    journal.recordEvent("sweep", {
     nodeId: row.nodeId,
     repo,
     detail: `${cr}: CI recovered at ${gate.headSha.slice(0, 8)}, the gate passes there — the CI-only park returns to awaiting-merge (no worker, no lane)`,
    });
   }
   if (row.mergeMessageId !== null) return; // its card is still up
  }
  const rebaseHold = unseenRebaseHold(rebases[0], gate.headSha);
  const settled = last !== undefined && (last.settled ?? 0) > 0
   ? `sage round ${last.round} settled ${last.settled} major(s) outside what the head added since the last clean round; ranger will file propose follow-up nodes after merge and name them on this card`
   : null;
  if (map.autoMerge && !needsEye && superseded === null && settled === null && rebaseHold === null) {
   const merge = await autoMerge({ row, pr, headSha: gate.headSha, cardTitle: title, rebases, ...(rebasePr === undefined ? {} : { rebasePr }) });
   if (merge === null) return;
   // A merge the forge did not squash is still a merge: record it and close,
   // and let the notice escalate it, never claiming a squash that did not happen.
   const { event, how, warnings } = mergedText(merge, cr, gate.headSha, map.base);
   journal.recordEvent("merged", { nodeId: row.nodeId, repo, detail: event });
   result.merged.push(row.nodeId);
   try {
    await github.deleteBranch?.(repo, pr.headRef, token);
   } catch (error) {
    journal.recordEvent("branch-delete-failed", { nodeId: row.nodeId, repo, detail: `${pr.headRef}: ${error instanceof Error ? error.message : String(error)}` });
   }
   try {
    await post(
     renderCard({
      emoji: "✅",
      status: "merged",
      nodeId: row.nodeId,
      title,
      meta: [`map: ${mapKey(map)}`],
      lines: [
       `Gate passed at \`${gate.headSha.slice(0, 8)}\` (CI, mergeable, sage 0 blockers / 0 majors${probesRequired ? ", probes" : ""}); ${how} by ranger. The node closes through the gate next.`,
       ...advisoryLine(verdict.advisory),
       ...warnings,
      ],
     }),
     `merge notice for #${row.nodeId}`,
    );
   } catch {
    /* the merged PR and the event are the record */
   }
   if (ctx.spawn !== undefined) {
    const pid = await startDeskWorker(ciPark ? { ...row, status: "awaiting-merge" } : row, { phase: "close" });
    if (pid !== null) {

     result.resumed.push(row.nodeId);
    }
   }
   return;
  }
  if (carded) return;

  const content = renderCard({
   emoji: "🔀",
   status: "merge needed",
   nodeId: row.nodeId,
   title,
   meta: [`map: ${mapKey(map)}`],
   lines: [
    `Gate passed at \`${gate.headSha.slice(0, 8)}\`: CI green, mergeable, base \`${map.base}\`, sage ${last?.round ?? "?"} round(s), the last with ${settled === null ? "0 blockers and 0 majors" : "no blocker or major that gates"} (machine evidence, not a sign-off).`,
    ...advisoryLine(verdict.advisory),
    ...(superseded !== null
     ? [`Note: ${superseded}; the reviewer may have missed it, check before you merge.${map.autoMerge ? " Auto-merge is held on this head for that reason." : ""}`]
     : []),
    ...(settled !== null
     ? [`Note: ${settled}. Read them before you merge.${map.autoMerge ? " Auto-merge is held on this head for that reason." : ""}`]
     : []),
    ...(rebaseHold !== null
     ? [`Note: ${rebaseHold}. Confirm the moved head is ranger's rebase before you merge.${map.autoMerge ? " Auto-merge is held for that reason." : ""}`]
     : []),
    ...(needsRebase ? [`The forge asks for a branch update first: update ${cr} onto \`${map.base}\`, then merge it.`] : []),
    ...(probesRequired
     ? [`Probes ${probePassText(repo, probe, gate.headSha)}`]
     : ["No probe tier on this map: CI and the tests are the only automated checks."]),
    needsEye
     ? `Labelled \`${NEEDS_EYE_LABEL}\`: your eye is the check. Merge it by hand (squash); ranger closes the node after the merge.`
     : `Merge it by hand (squash). For a \`propose\` node your merge is the ratification. Ranger closes the node after the merge; ${map.autoMerge ? "it does not merge this one itself" : "it never merges itself"}.`,
   ],
  });
  let evidence: Awaited<ReturnType<typeof viewsCard>> | undefined;
  if (needsEye && map.commands.views) {
   try { evidence = await viewsCard(viewsDirectory(journal.path, repo, row.nodeId, gate.headSha), gate.headSha); }
   catch (error) { evidence = { summary: `Sheet could not be made: ${redactViewsReason(String(error), process.env)}`, files: [] }; }
  }
  const message = viewsCardMessage(content, evidence);
  const label = `merge card for #${row.nodeId}`;
  let messageId: string;
  try {
   messageId = await post(message.content, label, message.files, message.embeds);
  } catch (error) {
   if (!message.files?.length && !message.embeds?.length) throw error;
   const reason = redactViewsReason(String(error), process.env).slice(-500);
   journal.recordEvent("merge-card", {
    nodeId: row.nodeId, repo, detail: `views delivery failed (informational): ${reason}`,
   });
   messageId = await post(
    `${content}\nVisual evidence could not be delivered: ${reason}. See the ${changeRequestNoun(repo)} views comment for the diff and full local sheet.`.slice(0, 2000),
    label,
   );
  }
  writeOwned(row, { mergeMessageId: messageId });
  journal.recordEvent("merge-card", { nodeId: row.nodeId, repo, detail: `${cr}, message ${messageId}${superseded !== null ? `; ${superseded}` : ""}${settled !== null ? `; ${settled}` : ""}${rebaseHold !== null ? `; ${rebaseHold}` : ""}` });
  result.cards.push(row.nodeId);
 }
}
