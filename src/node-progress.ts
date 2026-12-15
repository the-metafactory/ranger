import { z } from "zod";
import { principalLoginForRepo } from "./config.ts";
import { isGateFailedOutcome, parseHeadPark } from "./outcomes.ts";
import { lanePort } from "./forge-lanes.ts";
import type { ImplementContext } from "./implement.ts";
import type { ChangeRequest } from "./forge.ts";
import { FencedError, type Journal, type WorkerRow } from "./journal.ts";
import { ParkSignal } from "./signals.ts";
import { changesBesideReport } from "./blocked-report.ts";
import { assertNoClosingKeywords, commitsAhead, fetchBranch, fetchRemoteBranch, gitCredential, hasCommit, headSha, isAncestor, safeGit, vettedPush } from "./git-ops.ts";
import { recordKnownGood, trustedSnapshot } from "./git-trust.ts";
import { mapKey } from "./maps.ts";
import { changeRequestHeadRef } from "./forge-text.ts";
import { parseForgeRef } from "./forge-ref.ts";
import { assertResearchFindingsOnly } from "./research-ci.ts";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const phases = ["research", "implement", "review", "awaiting-review", "awaiting-merge", "close"] as const;
const evidenceSchema = z.object({ sha, kind: z.enum(["tests", "tests-gate", "review", "research-worker", "research-ci"]), result: z.enum(["passed", "failed", "unknown"]), detail: z.string() });
const checkpointSchema = z.object({
 version: z.literal(1), repo: z.string(), nodeId: z.string(), branch: z.string(), sha,
 phase: z.enum(phases),
 preservedSha: sha.nullable(), attestedReplayHead: sha.optional(), worktree: z.string(), evidence: z.array(evidenceSchema), durabilityError: z.string().nullable(),
});
export type NodeCheckpoint = z.infer<typeof checkpointSchema>;
export type ProgressEvidence = z.infer<typeof evidenceSchema>;
export class ProgressConflict extends ParkSignal {}
export type ProgressContext = Pick<ImplementContext, "journal" | "map" | "node" | "canonical" | "worktree" | "branch" | "generation" | "token">;
type ReplayContext = ProgressContext & Pick<ImplementContext, "config" | "github">;

const identity = (ctx: ProgressContext) => ({ repo: ctx.map.repo, nodeId: ctx.node.ref.id });

function recordedProgressRebase(ctx: ProgressContext, from: string, to: string): boolean {
 return ctx.journal.listRebases(ctx.map.repo, ctx.node.ref.id).some(rebase => rebase.from === from && rebase.to === to);
}

async function remoteWasRewound(ctx: ProgressContext, remote: string | null, preserved: string | null | undefined): Promise<boolean> {
 return remote !== null && preserved != null && remote !== preserved && await hasCommit(ctx.worktree, preserved) && await isAncestor(ctx.worktree, remote, preserved);
}

export function attestCheckpointReplay(journal: Journal, row: WorkerRow, range: string): void {
 const match = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(range);
 if (match === null || match[1] === match[2]) throw new Error("--attest-replay requires distinct full checkpoint and head SHAs as CHECKPOINT..HEAD");
 if (row.status !== "parked" && row.status !== "failed") throw new Error("only a parked or failed worker can receive a replay attestation");
 const expected = journal.nodeProgress(row.repo, row.nodeId);
 const previous = expected === null ? null : checkpointSchema.parse(JSON.parse(expected));
 if (previous?.repo !== row.repo || previous.nodeId !== row.nodeId ||
  previous.sha !== match[1] || previous.preservedSha !== match[1]) throw new Error("replay attestation does not match the preserved node checkpoint");
 if (!journal.saveNodeProgress(row.repo, row.nodeId, row.generation, expected, JSON.stringify({ ...previous, attestedReplayHead: match[2] }))) {
  throw new FencedError("checkpoint changed while recording replay attestation");
 }
 journal.recordEvent("worktree-prepared", { repo: row.repo, nodeId: row.nodeId, detail: `operator attested additional commits for replay ${range}` });
}

export const replayQueueKey = (repo: string, nodeId: string) => `replay-queue:${repo}#${nodeId}`;
export const replayDispatchKey = (repo: string, nodeId: string) => `replay-dispatch:${repo}#${nodeId}`;

export function parkedReplayRange(journal: Journal, row: WorkerRow, pr: ChangeRequest): string | null {
 if (row.status !== "parked" || row.phase !== "review" || pr.state !== "open") return null;
 const detail = row.outcome ?? "";
 if (!/^worktree [0-9a-f]{40} diverges from checkpoint /.test(detail) &&
  !isGateFailedOutcome(detail) && parseHeadPark(detail)?.kind !== "foreign" &&
  !/^origin\/\S+ contains the verified replay plus /.test(detail) && !detail.startsWith("checkpoint replay needs operator:") && !detail.startsWith("queued checkpoint replay")) return null;
 const raw = journal.nodeProgress(row.repo, row.nodeId);
 const parsed = checkpointSchema.safeParse(raw === null ? null : JSON.parse(raw));
 if (!parsed.success) return null;
 const cp = parsed.data;
 if (cp.nodeId !== row.nodeId || cp.repo !== row.repo || cp.branch !== pr.headRef || cp.preservedSha !== cp.sha ||
  cp.sha === pr.headSha || !sha.safeParse(pr.headSha).success) return null;
 return `${cp.sha}..${pr.headSha}`;
}

export function nodeCheckpoint(ctx: ProgressContext): NodeCheckpoint | null {
 const { repo, nodeId } = identity(ctx);
 const raw = ctx.journal.nodeProgress(repo, nodeId);
 if (raw === null) return null;
 const checkpoint = checkpointSchema.parse(JSON.parse(raw));
 if (checkpoint.repo !== repo || checkpoint.nodeId !== nodeId || checkpoint.branch !== ctx.branch) {
  throw new ProgressConflict(`progress checkpoint identity differs from ${repo}#${nodeId} branch ${ctx.branch}; reconcile it before resuming`);
 }
 if (checkpoint.evidence.some(evidence => evidence.sha !== checkpoint.sha)) throw new ProgressConflict("progress checkpoint contains evidence for a different SHA");
 return checkpoint;
}

interface CheckpointUpdate {
 sha?: string; preservedSha?: string; evidence?: ProgressEvidence; durabilityError?: string | null; phase?: NodeCheckpoint["phase"];
}

export function checkpointNode(ctx: ProgressContext, input: CheckpointUpdate = {}): Promise<NodeCheckpoint> {
 return saveCheckpoint(ctx, input);
}

async function saveCheckpoint(ctx: ProgressContext, input: CheckpointUpdate, replay?: { from: string; to: string }): Promise<NodeCheckpoint> {
 const { repo, nodeId } = identity(ctx);
 const expected = ctx.journal.nodeProgress(repo, nodeId);
 const previous = nodeCheckpoint(ctx);
 const current = input.sha ?? await headSha(ctx.worktree);
 const rebased = previous !== null && ((replay?.from === previous.sha && replay.to === current) || recordedProgressRebase(ctx, previous.sha, current));
 if (previous !== null && previous.sha !== current &&
  !rebased && (!(await hasCommit(ctx.worktree, previous.sha)) || !(await isAncestor(ctx.worktree, previous.sha, current)))) {
  throw new ProgressConflict(`checkpoint ${previous.sha} is not an ancestor of worktree ${current}; saved progress was retained, reconcile ${ctx.worktree} before resuming`);
 }
 const initial = ctx.node.node.kind === "research" ? "research" : "implement";
 const phase = input.phase ?? ctx.journal.getWorker(nodeId, repo)?.phase ?? initial;
 const same = previous?.sha === current;
 const invalidatesTests = input.evidence?.kind === "tests" && input.evidence.result !== "passed";
 const invalidatesResearch = input.evidence?.kind === "research-worker" && input.evidence.result !== "passed";
 const evidence = same ? previous.evidence.filter(item => item.kind !== input.evidence?.kind &&
  !(invalidatesTests && item.kind === "tests-gate") && !(invalidatesResearch && item.kind === "research-ci")) : [];
 if (input.evidence !== undefined) {
  if (input.evidence.sha !== current) throw new ProgressConflict(`evidence at ${input.evidence.sha} cannot certify checkpoint ${current}`);
  evidence.push(input.evidence);
 }
 const checkpoint: NodeCheckpoint = {
  version: 1, repo, nodeId, branch: ctx.branch, sha: current, worktree: ctx.worktree,
  ...(same && previous.attestedReplayHead !== undefined ? { attestedReplayHead: previous.attestedReplayHead } : {}),
  phase: !same || invalidatesTests || invalidatesResearch ? initial : phases.indexOf(previous.phase) > phases.indexOf(phase) ? previous.phase : phase,
  preservedSha: input.preservedSha ?? previous?.preservedSha ?? null, evidence,
  durabilityError: input.durabilityError === undefined ? previous?.durabilityError ?? null : input.durabilityError,
 };
 if (!ctx.journal.saveNodeProgress(repo, nodeId, ctx.generation, expected, JSON.stringify(checkpoint))) {
  throw new FencedError(`node ${nodeId}: progress checkpoint changed while saving ${current}`);
 }
 return checkpoint;
}

export async function progressRemote(ctx: ProgressContext): Promise<string | null> {
 await trustedSnapshot(ctx.journal, ctx.canonical, identity(ctx), mapKey(ctx.map));
 const ref = await fetchRemoteBranch(ctx.canonical, ctx.branch, gitCredential(ctx.map.repo, ctx.token));
 if (ref === null) return null;
 const result = await safeGit(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: ctx.canonical, timeoutMs: 10_000 });
 if (result.code !== 0 || !/^[0-9a-f]{40}$/.test(result.stdout.trim())) throw new ProgressConflict(`cannot read remote checkpoint for ${ctx.branch}`);
 return result.stdout.trim();
}

async function linearSeries(cwd: string, base: string, head: string) {
 const result = await safeGit(["log", "--reverse", "--topo-order", "--format=%H %P %T", `${base}..${head}`], { cwd });
 if (result.code !== 0) throw new ProgressConflict(`cannot inspect checkpoint history at ${head}: ${result.stderr.trim()}`);
 const commits: { sha: string; parent: string; tree: string }[] = [];
 for (const line of result.stdout.trim().split("\n")) {
  const fields = /^([0-9a-f]{40}) ([0-9a-f]{40}) ([0-9a-f]{40})$/.exec(line);
  if (fields === null || (commits.length > 0 && commits.at(-1)?.sha !== fields[2])) return [];
  commits.push({ sha: fields[1], parent: fields[2], tree: fields[3] });
 }
 return commits;
}

async function operatorPushRefusal(ctx: ReplayContext, from: string, to: string): Promise<string | null> {
 const operator = principalLoginForRepo(ctx.config, ctx.map.repo);
 const forge = ctx.github ?? lanePort(ctx.config, ctx.map.repo);
 if (!operator || !forge.operatorPushRefusal) return "authenticated operator push evidence is unavailable";
 const refusal = await forge.operatorPushRefusal({ repo: ctx.map.repo, branch: ctx.branch, from, to, operator }, ctx.token);
 if (refusal === null) ctx.journal.recordEvent("reviewed", { ...identity(ctx),
  detail: `GitHub verified ${operator}'s push chain on ${ctx.branch} from ${from} to ${to}` });
 return refusal;
}

async function containsCheckpointReplay(ctx: ReplayContext, checkpoint: NodeCheckpoint, remote: string): Promise<boolean> {
 const cwd = ctx.worktree;
 const base = await safeGit(["rev-parse", "--verify", `origin/${ctx.map.base}^{commit}`], { cwd });
 if (base.code !== 0) throw new ProgressConflict(`cannot resolve checkpoint base: ${base.stderr.trim()}`);
 const original = await linearSeries(cwd, base.stdout.trim(), checkpoint.sha);
 const rewritten = await linearSeries(cwd, base.stdout.trim(), remote);
 if (original.length === 0 || rewritten.length < original.length ||
  !(await isAncestor(cwd, original[0].parent, rewritten[0].parent))) return false;
 for (const [i, commit] of original.entries()) {
  const next = rewritten[i];
  const replay = await safeGit(["merge-tree", "--write-tree", `--merge-base=${commit.parent}`, next.parent, commit.sha], { cwd });
  if (replay.code !== 0 || replay.stdout.trim() !== next.tree) return false;
 }
 if (rewritten.length > original.length && checkpoint.attestedReplayHead !== remote) {
  const firstExtra = rewritten[original.length].sha;
  const refusal = await operatorPushRefusal(ctx, checkpoint.sha, remote);
  if (refusal === null) return true;
  ctx.journal.setHealth(replayQueueKey(ctx.map.repo, ctx.node.ref.id), `${checkpoint.sha}..${remote}`);
  throw new ProgressConflict(`checkpoint replay needs operator: ${refusal}. origin/${ctx.branch} contains the verified replay plus ${rewritten.length - original.length} additional commit(s) starting at ${firstExtra}; inspect the additional work, then resume-node ${ctx.node.ref.id} --map ${mapKey(ctx.map)} --attest-replay ${checkpoint.sha}..${remote}`);
 }
 return true;
}

async function adoptExternalReplay(ctx: ReplayContext, checkpoint: NodeCheckpoint, here: string, remote: string): Promise<boolean> {
 const saved = checkpoint.sha;
 if (here !== saved && here !== remote) return false;
 if (saved === remote || recordedProgressRebase(ctx, saved, remote) || !(await hasCommit(ctx.worktree, saved))) return false;
 if (await isAncestor(ctx.worktree, saved, remote) || await isAncestor(ctx.worktree, remote, saved)) return false;
 if (!(await containsCheckpointReplay(ctx, checkpoint, remote))) return false;
 if ((await changesBesideReport(ctx.worktree)).length > 0) throw new ProgressConflict("worktree has uncommitted changes; reconcile before adopting the rebased checkpoint");
 ctx.journal.assertGeneration(ctx.node.ref.id, ctx.map.repo, ctx.generation, "adopt verified checkpoint replay");
 if (await headSha(ctx.worktree) !== here) throw new ProgressConflict("worktree moved while verifying the checkpoint replay");
 if (here !== remote) {
  const moved = await safeGit(["reset", "--keep", remote], { cwd: ctx.worktree });
  if (moved.code !== 0) throw new ProgressConflict(`cannot adopt verified checkpoint replay: ${moved.stderr.trim()}`);
 }
 await saveCheckpoint(ctx, { sha: remote, preservedSha: remote, durabilityError: null }, { from: saved, to: remote });
 ctx.journal.recordEvent("worktree-prepared", { ...identity(ctx), detail: `verified checkpoint ${saved} replayed on origin/${ctx.branch} at ${remote}; verification gates reset` });
 return true;
}

export async function reconcileNodeProgress(ctx: ReplayContext, remote: string | null,
 sync?: (head: string) => Promise<void>): Promise<void> {
 const previous = nodeCheckpoint(ctx);
 let here = await headSha(ctx.worktree);
 const saved = previous?.sha;
 const pin = ctx.journal.getHealth(replayDispatchKey(ctx.map.repo, ctx.node.ref.id));
 const queued = pin?.startsWith(`${ctx.generation}:`) === true;
 if (queued && pin !== `${ctx.generation}:${saved}..${remote}`) throw new ProgressConflict("queued checkpoint replay changed before verification; checking the current head on the next tick");
 if (previous !== null && remote !== null && previous.preservedSha === previous.sha &&
  await adoptExternalReplay(ctx, previous, here, remote)) return;
 if (queued) {
  if (saved === undefined || remote === null || !(await isAncestor(ctx.worktree, saved, remote)) ||
   !(await isAncestor(ctx.worktree, here, remote)) || (await changesBesideReport(ctx.worktree)).length > 0) {
   throw new ProgressConflict(`queued checkpoint replay could not reproduce saved work ${saved} in a clean tree at ${remote}; inspect both histories`);
  }
  const refusal = await operatorPushRefusal(ctx, saved, remote);
  if (refusal !== null) throw new ProgressConflict(`checkpoint replay needs operator: ${refusal}`);
 }
 if (saved !== undefined && saved !== here) {
  if (!(await hasCommit(ctx.worktree, saved))) throw new ProgressConflict(`saved checkpoint ${saved} is unavailable; recover ${previous?.worktree} before resuming ${ctx.worktree}`);
  if (await isAncestor(ctx.worktree, here, saved)) {
   await align(saved);
   here = await headSha(ctx.worktree);
  } else if (!(await isAncestor(ctx.worktree, saved, here)) && !recordedProgressRebase(ctx, saved, here)) {
   throw new ProgressConflict(`worktree ${here} diverges from checkpoint ${saved}; reconcile both before resuming`);
  }
 }
 if (remote !== null && remote !== here) {
  if (await remoteWasRewound(ctx, remote, previous?.preservedSha)) {
   throw new ProgressConflict(`origin/${ctx.branch} went back to ${remote.slice(0, 8)} (${remote}) from preserved ${previous?.preservedSha}; nothing was pushed over the rewind, reconcile ${ctx.worktree}`);
  }
  if (sync !== undefined) await sync(remote);
  else if (await isAncestor(ctx.worktree, here, remote)) await align(remote);
  else if (!(await isAncestor(ctx.worktree, remote, here))) throw new ProgressConflict(`worktree ${here} diverges from origin/${ctx.branch} ${remote}; reconcile both before resuming`);
 }
 here = await headSha(ctx.worktree);
 if (await commitsAhead(ctx.worktree, ctx.map.base) > 0) {
  await checkpointNode(ctx, { sha: here, ...(remote === null ? {} : { preservedSha: remote }) });
 }
 async function align(target: string): Promise<void> {
  if ((await changesBesideReport(ctx.worktree)).length > 0) throw new ProgressConflict(`worktree ${here} has uncommitted changes and checkpoint head is ${target}; commit or reconcile ${ctx.worktree} before resuming`);
  ctx.journal.assertGeneration(ctx.node.ref.id, ctx.map.repo, ctx.generation, "recover committed progress");
  const moved = await safeGit(["merge", "--ff-only", target], { cwd: ctx.worktree, timeoutMs: 60_000 });
  if (moved.code !== 0) throw new ProgressConflict(`cannot recover ${target} into ${ctx.worktree}: ${moved.stderr.trim()}`);
 }
}

export async function preserveNodeProgress(ctx: ProgressContext, refusal?: string,
 policy: (sha: string) => Promise<void> = sha => progressPushPolicy(ctx, sha)): Promise<string | null> {
 const { repo, nodeId } = identity(ctx);
 let current: string | undefined;
 try {
  if (refusal !== undefined) throw new Error(`remote preservation refused by the supervisor safety gate: ${refusal}`);
  if (await commitsAhead(ctx.worktree, ctx.map.base) === 0) return null;
  const snapshot = await trustedSnapshot(ctx.journal, ctx.canonical, { repo, nodeId }, mapKey(ctx.map));
  current = await headSha(ctx.worktree);
  const checkpoint = await checkpointNode(ctx, { sha: current });
  await policy(current);
  const remote = await progressRemote(ctx);
  if (await remoteWasRewound(ctx, remote, checkpoint.preservedSha)) {
   throw new ProgressConflict(`origin/${ctx.branch} was rewound from ${checkpoint.preservedSha} to ${remote}; remote preservation refused`);
  }
  await assertNoClosingKeywords(ctx.worktree, ctx.map.base, parseForgeRef(repo).forge);
  ctx.journal.assertGeneration(nodeId, repo, ctx.generation, "preserve committed progress");
  const vetted = await vettedPush({ worktree: ctx.worktree, canonical: ctx.canonical, branch: ctx.branch,
   source: current, credential: gitCredential(repo, ctx.token), configSnapshot: snapshot });
  recordKnownGood(ctx.journal, ctx.canonical, vetted, "preserved committed progress");
  await checkpointNode(ctx, { sha: current, preservedSha: current, durabilityError: null });
  ctx.journal.recordEvent("progress-preserved", { repo, nodeId, detail: `${ctx.branch} preserved at ${current}; verification gates remain outstanding` });
  return null;
 } catch (error) {
  if (error instanceof FencedError) throw error;
  const state = refusal === undefined ? `committed progress${current === undefined ? "" : ` at ${current}`}` : "commit state is unknown because the supervisor safety gate refused Git access";
  const detail = `durability failure: ${state}; work is not confirmed recoverable on another machine; local recovery: ${ctx.worktree} (${ctx.branch}); ${String(error).slice(0, 400)}`;
  if (current !== undefined && !(error instanceof ProgressConflict)) {
   try { await checkpointNode(ctx, { sha: current, durabilityError: detail }); }
   catch (checkpointError) { if (checkpointError instanceof FencedError) throw checkpointError; }
  }
  ctx.journal.recordEvent("progress-preservation-failed", { repo, nodeId, detail });
  return detail;
 }
}

export async function confirmPreservedProgress(ctx: ProgressContext, current: string): Promise<void> {
 let confirmed = false;
 try { confirmed = await progressRemote(ctx) === current; }
 catch (error) { if (error instanceof FencedError) throw error; }
 if (!confirmed) {
  const failure = await preserveNodeProgress(ctx);
  if (failure !== null) throw new ProgressConflict(failure);
  const remote = await progressRemote(ctx);
  if (remote === null || !(await isAncestor(ctx.worktree, current, remote))) {
   throw new ProgressConflict(`durability failure: origin/${ctx.branch} does not confirm committed ${current}; local recovery: ${ctx.worktree}; no remote preservation was recorded`);
  }
 }
 await checkpointNode(ctx, { sha: current, preservedSha: current, durabilityError: null });
}

async function progressPushPolicy(ctx: ProgressContext, sha: string): Promise<void> {
 if (ctx.node.node.kind !== "research") return;
 const base = ctx.journal.getWorker(ctx.node.ref.id, ctx.map.repo)?.researchBaseSha;
 if (base == null) throw new ProgressConflict(`research pre-worker base is missing for ${ctx.branch}; operator intervention required`);
 const checkedOut = await safeGit(["symbolic-ref", "--short", "HEAD"], { cwd: ctx.worktree, timeoutMs: 10_000 });
 if (checkedOut.code !== 0 || checkedOut.stdout.trim() !== ctx.branch) throw new ProgressConflict(`research worktree is not on ${ctx.branch}; remote preservation refused`);
 await assertResearchFindingsOnly(ctx.canonical, base, sha);
}

async function mergedHeadContains(ctx: ProgressContext, pr: ChangeRequest, here: string): Promise<boolean> {
 if (pr.state !== "merged") return false;
 try {
  if (!(await hasCommit(ctx.worktree, pr.headSha))) {
   await fetchBranch(ctx.canonical, changeRequestHeadRef(ctx.map.repo, pr.iid), gitCredential(ctx.map.repo, ctx.token));
   if (!(await hasCommit(ctx.worktree, pr.headSha))) return false;
  }
  return await isAncestor(ctx.worktree, here, pr.headSha);
 } catch (error) {
  if (error instanceof FencedError) throw error;
  return false;
 }
}

async function mergedResultContains(ctx: ProgressContext, pr: ChangeRequest, here: string): Promise<boolean> {
 const merged = pr.mergeCommitSha ?? null;
 if (pr.state !== "merged" || merged === null) return false;
 try {
  if (!(await hasCommit(ctx.worktree, merged))) {
   await fetchBranch(ctx.canonical, ctx.map.base, gitCredential(ctx.map.repo, ctx.token));
   if (!(await hasCommit(ctx.worktree, merged))) return false;
  }
  const tree = await safeGit(["rev-parse", "--verify", `${merged}^{tree}`], { cwd: ctx.worktree, timeoutMs: 10_000 });
  if (tree.code !== 0) return false;
  const trial = await safeGit(["merge-tree", "--write-tree", "--no-messages", merged, here], { cwd: ctx.worktree, timeoutMs: 60_000 });
  return trial.code === 0 && trial.stdout.split("\n")[0]?.trim() === tree.stdout.trim();
 } catch (error) {
  if (error instanceof FencedError) throw error;
  return false;
 }
}

export async function preserveUnmergedClosure(ctx: ProgressContext, pr: ChangeRequest): Promise<void> {
 const here = await headSha(ctx.worktree);
 const saved = nodeCheckpoint(ctx);
 if (saved !== null && saved.sha !== here &&
  (!(await hasCommit(ctx.worktree, saved.sha)) || !(await isAncestor(ctx.worktree, saved.sha, here)))) {
  throw new ProgressConflict(`checkpoint ${saved.sha} is missing from worktree ${here}; reconcile ${saved.worktree} before closure cleanup`);
 }
 if (here === pr.headSha || await isAncestor(ctx.worktree, here, `origin/${ctx.map.base}`)) return;
 if (await mergedHeadContains(ctx, pr, here)) return;
 if (await mergedResultContains(ctx, pr, here)) return;
 const failure = await preserveNodeProgress(ctx);
 throw new ProgressConflict(`merged PR ${pr.iid} covers ${pr.headSha}, but worktree ${here} contains additional committed progress; reconcile ${ctx.worktree} before closing${failure === null ? `; preserved at ${here} on origin/${ctx.branch}` : `; ${failure}`}`);
}
