import { matchesPlacementBrief } from "./remote-test/placement-intent.ts";
import { nodePreflight, selectNodeSubstrate, pinnedNodeSubstrate } from "./node-dependency.ts";
import { OperationFailure, processOutcome, workerOutcome, failureOutcome, type OperationOutcome } from "./operation-outcome.ts";
import { activeRecovery, activeRecoveryReason, completeRecovery, completeRecoveryChecks, nodeRecoveryScope, recordRecovery, recoveryHold, refundRecoveryReservation, reserveRecovery } from "./recovery.ts";
import { requireReachable, requireEndpoint, type EndpointProbe, type EndpointLookup } from "./endpoint.ts";
import { acquireGeneration } from "./node-ownership.ts";
import { checkpointNode, confirmPreservedProgress, nodeCheckpoint, preserveNodeProgress, progressRemote, reconcileNodeProgress, ProgressConflict } from "./node-progress.ts";
import type { RunOutcome } from "@the-metafactory/myelin";
import { fileStemFor, parseForgeRef, qualifiedRepo } from "./forge-ref.ts";
import { graphReadToken, laneCredentialRefusal, lanePort, type ReadGate } from "./forge-lanes.ts";
import { branchUrl, changeRequestLabel, ciRunNoun, nodeCommentUrl } from "./forge-text.ts";
import { mapKey } from "./maps.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { RangerConfig, RangerMapConfig } from "./config.ts";
import { canonicalDir, principalLoginForRepo } from "./config.ts";
import { principalFiled } from "./approval-spec.ts";
import { DiscordAnnouncer } from "./announce.ts";
import { renderCard } from "./card-render.ts";
import { exitText, runCmd, type RunOptions } from "./exec.ts";
import {
 cloneUrl,
 fastForwardCanonical,
 fetchRemoteBranch,
 assertGitUntouched,
 gitCredential,
 safeGit,
 type GitCredential,
 type GitState,
 GitSafetyError,
 vettedPush,
} from "./git-ops.ts";
import { GRAPH_CALL_TIMEOUT_MS, graphNode, type NodeResult } from "./graph.ts";
import {
 checkKnownGood,
 isRefusal,
 recordIfUnchanged,
 recordKnownGood,
 tamperOutcome,
 trustFreshClone,
} from "./git-trust.ts";
import { closeTimeoutForNode, graphClose, graphDecisions, graphPropose, type CloseResult, type ProposeResult } from "./graph-write.ts";
import {
 implementBranchFor,
 runImplement,
 type ImplementContext,
 type ImplementOutcome,
 type Reviewer,
 workerRunFor,
} from "./implement.ts";
import { FencedError, type Journal, type WorkerPatch } from "./journal.ts";
import { assembleResearchPrompt } from "./prompt.ts";
import { IMPLEMENT_KINDS } from "./route.ts";
import {
 hookStopReason,
 markSubstrateCapped,
 describeWorkerModel,
 nodeWorkerCommandFor,
 workerModelFor,
 type CapSignal,
 type QuotaReading,
 type SubstrateName,
 type SubstrateReaders,
} from "./substrate.ts";
import { sageAppInstallation } from "./sage-auth.ts";
import { resolveReadOnlyToken, type ResolvedToken } from "./token-gate.ts";
import type { FetchFn } from "./github.ts";
import { workerEnv } from "./worker-env.ts";
import { assertNotPrincipal, type CommitAuthor } from "./identity.ts";
import { sessionJournalPath } from "./journal-guard.ts";
import { saveWorkerLog } from "./worker-log.ts";
import { BudgetDeferral } from "./budget.ts";
import { findNodePr, finishClosedElsewhere } from "./closed-elsewhere.ts";
import type { ForgePort } from "./forge.ts";
import { BuildQuotaWait, HostLoadPark, parkCause, ParkSignal, ReviewRateLimitWait } from "./signals.ts";
import { implementLane } from "./lanes.ts";
import { journalOutcome, policyBlockedOutcome } from "./outcomes.ts";
import { heldPark, journalPark, OTHER, plainPark, recoveryPark, type Park, type ParkCause, type StatedPark } from "./park-reason.ts";
import { assertResearchFindingsOnly, researchCi, type ResearchCiTiming } from "./research-ci.ts";
import { refreshCloseProbeRefs } from "./close-probes.ts";
import { proposalMarker } from "./ratify.ts";
import { closeGraphEscalation } from "./card-sync.ts";

export { proposalMarker };

export { gitAuthEnv } from "./git-ops.ts";

/**
 * The detached run-node supervisor (design §4, build-path steps 3–4).
 *
 * One node = one worker session. The supervisor takes the node as a new
 * occupant (a fresh generation, #23 F1), bootstraps a worktree off the
 * canonical checkout, and runs the kind's SOP: research (findings branch →
 * gated close) or the implement lane (implement.ts: tests → PR → sage →
 * merge escalation → gated close). The worker session never holds a
 * credential; every outward action is the supervisor's, and fenced.
 */

export interface RunNodeOutcome {
 nodeId: string;
 repo: string;
 status: "success" | "released" | "failed" | "refused" | "skipped" | "parked" | "awaiting-merge" | "proposed";
 detail: string;
 workerExit: number | null;
 close?: CloseResult;
 /** A `propose` research node's `close --propose` (node #246). */
 proposal?: ProposeResult;
 prNumber?: number;
}

const RUN_NODE_OUTCOMES = {
 success: "succeeded",
 failed: "failed",
 parked: "blocked",
 released: "cancelled",
 "awaiting-merge": "succeeded",
 proposed: "succeeded",
 refused: "blocked",
 skipped: null,
} as const satisfies Record<RunNodeOutcome["status"], RunOutcome | null>;

/** The settled run-node status mapping; skipped generations have no envelope. */
export function runNodeRunOutcome(status: RunNodeOutcome["status"]): RunOutcome | null {
 return RUN_NODE_OUTCOMES[status];
}

export interface RunNodeContext {
 config: RangerConfig;
 map: RangerMapConfig;
 /** Machine-account write token (resolved + principal-checked by the caller). */
 token: string;
 botIdentity: string;
 /** A GitLab map's commit identity, from the write gate (`assertWriteIdentity`, node #127). */
 commitAuthor?: CommitAuthor;
 journal: Journal;
 /** Observe the existing map-root read without fetching it again for the run ledger. */
 onMapRootRead?: (root: NodeResult) => void;
 generation?: number;
 graphReadNode?: typeof graphNode;
 endpointProbe?: EndpointProbe;
 endpointLookup?: EndpointLookup;
 now?: () => Date;
 onGenerationBegun?: (generation: number) => void;
 /**
  * Worker command + leading args; the prompt is appended as the final arg.
  * Defaults to the selected substrate's command (`workerCommandFor`);
  * `RANGER_WORKER_CMD` overrides the implement lane's, unlabelled
  * (`envWorkerOverride`). Tests point this
  * at a fake worker script.
  */
 workerCommand?: string[];
 /** Wall-clock budget in minutes (overrides config.workers.wallClockMin). */
 wallClockMin?: number;
 /** For tests: drive the supervisor with an injected worker prompt instead of spawning. */
 worker?: (
  prompt: string,
  opts: RunOptions,
 ) => Promise<{ code: number; stdout: string; stderr: string }>;
 /** For tests: the supervisor's forge and implement lane's reviewer. */
 github?: ForgePort;
 /** Injectable CI timing for tests; production uses the default settling window. */
 researchCiTiming?: ResearchCiTiming;
 reviewer?: Reviewer;
 sageAppFetch?: FetchFn;
 /** For tests: the read-only token (defaults to the map's `auth.readOnlyTokens` env). */
 readOnlyToken?: string;
 /** For tests: the read gate a GitLab map's graph reads run under (default: `assertReadOnlyToken`). */
 readGate?: ReadGate;
 /** For tests: the first session's substrate (later sessions after a cap are selected). */
 substrate?: SubstrateName;
 /** For tests: the quota readers (with an injected worker, reviewer or command and none injected, reads fail closed). */
 substrateReaders?: SubstrateReaders;
 viewsDependencies?: ImplementContext["viewsDependencies"];
 /** For tests: the implement lane's repo-command runner (install/test/probe). */
 shellRun?: ImplementContext["shellRun"];
 testBackend?: ImplementContext["testBackend"];
 workerTransport?: ImplementContext["workerTransport"];
 /** Probe-tier host load, quiet-host wait and channel post (tests inject them). */
 hostLoad?: ImplementContext["hostLoad"];
 quietHost?: ImplementContext["quietHost"];
 announce?: ImplementContext["announce"];
 /** Fix-the-base node filing (node #152); tests inject a fake graph port. */
 fixNode?: ImplementContext["fixNode"];
 mergeablePoll?: ImplementContext["mergeablePoll"];
 ciSettle?: ImplementContext["ciSettle"];
 releases?: ImplementContext["releases"];
}

/** The worktree dir for a node, under the canonical checkout. */
export function worktreeDir(canonical: string, nodeId: string): string {
 return join(canonical, ".worktrees", `node-${nodeId}`);
}

/** `node/<N>-<slug>` — the worktree branch (design §4). */
export function worktreeBranch(nodeId: string, slug: string): string {
 return `node/${nodeId}-${slug}`;
}

/**
 * The research branch the worker must create + push. Prefer the declared
 * `git-ref-exists research/…` probe's ref — the close gate probes that exact
 * ref — else fall back to `research/<slug>`.
 */
export function researchBranchFor(node: {
 title: string;
 probes?: { type: string; ref?: string }[];
}): string {
 const refProbe = (node.probes ?? []).find(
  (p) =>
   p.type === "git-ref-exists" &&
   typeof p.ref === "string" &&
   p.ref.startsWith("research/"),
 );
 if (refProbe?.ref !== undefined) return refProbe.ref;
 return `research/${slugify(node.title)}`;
}

export function slugify(title: string): string {
 const slug = title
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 48);
 return slug.length === 0 ? "node" : slug;
}

/**
 * Ensure the canonical checkout exists (clone on first use; true when it
 * cloned). Read-only ops only. The clone URL is the map's forge host, and the
 * credential must be the map's own (node #127). The clone lands in a
 * temporary sibling and is renamed into place only once it succeeded, so a
 * clone that fails or is killed leaves no `.git` a later run would trust
 * (node #460).
 */
export async function bootstrapCanonical(
 dir: string,
 repo: string,
 credential: GitCredential,
 opts: { cloneTimeoutMs?: number } = {},
): Promise<boolean> {
 const forge = parseForgeRef(repo);
 if (credential === undefined || credential.token.trim().length === 0 || qualifiedRepo(credential.forge) !== qualifiedRepo(forge)) {
  throw new GitSafetyError(`no write credential for ${repo} — refusing to clone its canonical checkout`);
 }
 if (existsSync(dir) && existsSync(join(dir, ".git"))) {
  return false;
 }
 const parent = resolve(dir, "..");
 mkdirSync(parent, { recursive: true });
 const partial = mkdtempSync(join(parent, `.${basename(dir)}.cloning-`));
 const timeoutMs = opts.cloneTimeoutMs ?? CANONICAL_CLONE_TIMEOUT_MS;
 try {
  const result = await safeGit(["clone", cloneUrl(forge), partial], { cwd: parent, credential, timeoutMs });
  if (result.code !== 0) {
   throw new Error(
    `cannot bootstrap canonical checkout ${dir} (git clone, ${exitText(result, timeoutMs)}): ${result.stderr.trim()}`,
   );
  }
  renameSync(partial, dir);
 } finally {
  rmSync(partial, { recursive: true, force: true });
 }
 return true;
}

/**
 * A canonical clone fetches history only (LFS objects stay on the remote):
 * seelite's pack is 601 MiB, 77 s at the 7.8 MiB/s its killed first clone saw,
 * too close to the 120 s that clone had.
 */
export const CANONICAL_CLONE_TIMEOUT_MS = 600_000;

/**
 * Add a worktree off origin/<base> (adopts an existing one on conflict).
 * `branch` overrides the `node/<N>-<slug>` default (a declared
 * `git-merged-into` probe names the branch the close checks).
 *
 * A branch missing locally can still exist on origin: an open PR's node
 * branch after a fresh canonical clone, or one pushed after the clone. It
 * starts at the remote head, not at the base, or the review phase reads the
 * base's newer commits as unpushed work (#456). The one-branch fetch uses a
 * glob refspec, which matches nothing without failing, so an absent branch is
 * read from the refs, not from git's localized stderr; `--prune` drops a
 * tracking ref whose branch origin has deleted, and the glob's prefix matches
 * only add tracking refs. A fetch failure throws: falling back to the base on
 * a network error would recreate #456.
 */
export async function bootstrapWorktree(
 canonical: string,
 nodeId: string,
 slug: string,
 credential: GitCredential,
 branchOverride?: string,
 base = "main",
): Promise<string> {
 const dir = worktreeDir(canonical, nodeId);
 if (existsSync(dir)) {
  return dir; // adopt — a crashed worker's worktree is reused (design §7).
 }
 const branch = branchOverride ?? worktreeBranch(nodeId, slug);
 // The branch can already exist without a worktree — orphaned after a pruned
 // worktree or a prior run — and `-b` would fail on it. Add the worktree from
 // the existing branch instead (adopt semantics). Found live on node #19.
 const existing = await safeGit(
  ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
  { cwd: canonical, timeoutMs: 10_000 },
 );
 // No tracking lines on a new branch: they land in the shared config, which
 // the known-good check compares across runs (node #81). The tamper state
 // leaves out only a node branch's plain remote + merge pair (node #63), and
 // `branch.autoSetupRebase=always` adds a `rebase` line to it, a probe-named
 // branch none at all. `--no-track` also overrides `branch.autoSetupMerge`.
 // Ranger's git calls name their refs and never use the upstream.
 const args =
  existing.code === 0
   ? ["worktree", "add", dir, branch]
   : [
      "worktree", "add", "--no-track", dir, "-b", branch,
      (await fetchRemoteBranch(canonical, branch, credential)) ?? `origin/${base}`,
     ];
 // worktree add fires post-checkout; safeGit keeps a planted hook from
 // running with the supervisor's credentials.
 const timeoutMs = 60_000;
 const result = await safeGit(args, {
  cwd: canonical,
  credential,
  canonical,
  timeoutMs,
 });
 if (result.code !== 0) {
  throw new Error(
   `cannot add worktree for node ${nodeId} (${exitText(result, timeoutMs)}): ${result.stderr.trim()}`,
  );
 }
 return dir;
}


function workerSource(ctx: RunNodeContext): "model" | "command" {
 return ctx.worker !== undefined || ctx.workerCommand !== undefined || process.env.RANGER_WORKER_CMD ? "command" : "model";
}

function defaultWorkerCommand(): string[] {
 const envCmd = process.env.RANGER_WORKER_CMD;
 if (envCmd !== undefined && envCmd.length > 0) return [envCmd];
 return ["claude", "-p"];
}

/**
 * The operator's `RANGER_WORKER_CMD` (no in-process injection): a fixed
 * command whose substrate ranger cannot know. Build selection is skipped and
 * the session runs unlabelled: its heads read back as Pi-written (node #45
 * brief), its output is read as plain text and no cap is inferred from it.
 * Review selection still reads the real quota.
 */
function envWorkerOverride(ctx: RunNodeContext): string[] | undefined {
 if (ctx.workerCommand !== undefined || ctx.worker !== undefined) return undefined;
 return process.env.RANGER_WORKER_CMD ? defaultWorkerCommand() : undefined;
}

/** Resolve the worker command: explicit override > the substrate's command. */
export function resolveWorkerCommand(
 ctx: RunNodeContext,
 substrate: SubstrateName,
 canonical: string,
): string[] {
 return (
  ctx.workerCommand ??
  nodeWorkerCommandFor(substrate, ctx.config, join(canonical, ".git"), ctx.map.claudeSession)
 );
}

/** An in-process worker, reviewer or command: a test run, never the real CLIs' quota. */
function injected(ctx: RunNodeContext): boolean {
 return ctx.workerCommand !== undefined || ctx.worker !== undefined || ctx.reviewer !== undefined;
}

const failingRead = (): Promise<QuotaReading> =>
 Promise.reject(new Error("quota reads are off under an injected worker, reviewer or command"));

/**
 * The quota readers: injected ones, else the real CLIs — except under an
 * injected worker, reviewer or command (tests), where reads fail closed
 * rather than spawn a real `claude` or `codex`.
 */
function resolveReaders(ctx: RunNodeContext): SubstrateReaders | undefined {
 if (ctx.substrateReaders !== undefined) return ctx.substrateReaders;
 return injected(ctx) ? { claude: failingRead, codex: failingRead, antigravity: failingRead } : undefined;
}

/**
 * Select the substrate for a worker session (node #45): refresh both strong
 * readings, then share builds by headroom among the eligible, else Pi.
 * Substrates capped earlier in this run are left out.
 */
async function selectBuildSubstrate(
 ctx: RunNodeContext,
 excluded: ReadonlySet<SubstrateName>,
): Promise<{ substrate: SubstrateName | null; chosenOn: string }> {
 if (ctx.substrate !== undefined && excluded.size === 0) {
  return { substrate: ctx.substrate, chosenOn: "fixed by the caller" };
 }
 return selectNodeSubstrate(ctx.journal, ctx.config, excluded, resolveReaders(ctx));
}

/**
 * Back to the last pushed state before another substrate resumes the node
 * (node #45): the pushed branch when there is one, else the base. A capped
 * session's unpushed commits and files are dropped.
 */
async function resetToPushed(worktree: string, branch: string, base: string): Promise<void> {
 const pushed = await safeGit(
  ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
  { cwd: worktree, timeoutMs: 10_000 },
 );
 const target = pushed.code === 0 ? pushed.stdout.trim() : `origin/${base}`;
 for (const args of [["reset", "--hard", target], ["clean", "-fd"]]) {
  const r = await safeGit(args, { cwd: worktree, timeoutMs: 60_000 });
  if (r.code !== 0) {
   throw new GitSafetyError(`cannot reset ${worktree} to ${target} (git ${args[0]}): ${r.stderr.trim()}`);
  }
 }
}

/**
 * A session or review hit its substrate's limit (node #45): mark the substrate
 * capped, journal it, and put the worktree back to the last pushed state so
 * the next eligible substrate resumes from there. Not counted toward attempts
 * or the dead-man switch.
 */
async function handleSubstrateCap(
 ctx: RunNodeContext,
 run: { nodeId: string; generation: number; worktree: string; branch: string },
 cap: CapSignal,
 outcome: ImplementOutcome,
 capped: Set<SubstrateName>,
): Promise<void> {
 const { journal, map } = ctx;
 capped.add(cap.substrate);
 markSubstrateCapped(journal, cap.substrate, cap.resetsAt, new Date());
 const resets = cap.resetsAt === null ? "unknown" : new Date(cap.resetsAt * 1000).toISOString();
 journal.recordEvent("substrate-capped", {
  nodeId: run.nodeId,
  repo: map.repo,
  detail: `${cap.substrate} hit its limit (resets ${resets}); resuming on the next eligible substrate: ${outcome.detail}`.slice(0, 400),
 });
 journal.assertGeneration(run.nodeId, ctx.map.repo, run.generation, "resume on another substrate");
 await resetToPushed(run.worktree, run.branch, map.base);
}

/** Count a failure toward the dead-man switch, pausing claiming at the threshold. */
function countFailure(config: RangerConfig, journal: Journal, repo: string): void {
 const count = journal.bumpDeadman();
 if (count >= config.workers.deadmanThreshold) {
  journal.setPaused(true);
  journal.recordEvent("deadman-paused", {
   repo,
   detail: `dead-man tripped at ${count} consecutive failures`,
  });
 }
}

/**
 * A run that failed. A transient GitHub error (`transient.ts`) is not the
 * node's fault: it is not counted toward the dead-man switch, and the row is
 * left running under this supervisor's PID, so when the process exits the
 * sweep finds a crashed worker and respawns it (bounded by maxAttempts) —
 * the implement lane re-derives its phase from GitHub, so finished work is
 * kept. Any other failure counts and ends the row as failed.
 */
function failNode(config: RangerConfig, journal: Journal, args: {
 nodeId: string; repo: string; detail: string; reason?: ParkCause; outcome?: OperationOutcome; now?: Date;
}): void {
 const { nodeId, repo, detail, now = new Date() } = args;
 let outcome = args.outcome ?? { kind: "code" as const, operation: "worker-result", evidence: detail, action: "repair the failure and resume" };
 if (outcome.kind === "success") outcome = { kind: "unknown", operation: outcome.operation, evidence: "failure path returned a success outcome", action: "inspect the unknown failure before resuming" };
 if (outcome.kind !== "code") {
  const generation = journal.getWorker(nodeId, repo)?.generation;
  if (generation === undefined) throw new Error("recovery needs an owner");
  const state = recordRecovery(journal, nodeRecoveryScope(repo, nodeId), { ...outcome, evidence: detail }, { now: now, owner: { nodeId, repo, generation } });
  const park = recoveryPark(state);
  journal.recordEvent(outcome.kind === "infrastructure" || outcome.kind === "dependency" ? "transient" : "parked", { nodeId, repo, detail: park.sentence });
  stop(journal, nodeId, repo, "parked", park);
  return;
 }
 stop(journal, nodeId, repo, "failed", { sentence: detail, reason: args.reason ?? OTHER });
 countFailure(config, journal, repo);
}

/** Mark the row terminal: the supervisor PID is released only here (F1). */
function release(journal: Journal, nodeId: string, repo: string, ended: WorkerPatch): void {
 journal.updateWorker(nodeId, repo, { ...ended, pid: null, workerPgid: null, finishedAt: new Date().toISOString() });
}

function stop(journal: Journal, nodeId: string, repo: string, status: "failed" | "parked", park: Park): void {
 release(journal, nodeId, repo, { status, park: journalPark(park) });
}

function finish(journal: Journal, nodeId: string, repo: string, status: "success" | "released", outcome: string): void {
 release(journal, nodeId, repo, { status, outcome: journalOutcome(outcome) });
 if (status === "success") completeRecovery(journal, nodeRecoveryScope(repo, nodeId));
}

/**
 * Run one node to completion (or to its awaiting-merge hand-off). Returns the
 * outcome and records it in the journal.
 */
export async function runNode(
 nodeId: string,
 ctx: RunNodeContext,
): Promise<RunNodeOutcome> {
 const { config, token } = ctx;
 let journal = ctx.journal;
 const map = ctx.map;
 const repo = map.repo;
 const refusal = laneCredentialRefusal(config, repo);
 if (refusal !== null) return { nodeId, repo, status: "refused", detail: refusal, workerExit: null };
 const row = journal.getWorker(nodeId, repo);
 journal.assertWorkerRoot(nodeId, repo, map.root);
 const base: RunNodeOutcome = {
  nodeId,
  repo,
  status: "skipped",
  detail: "",
  workerExit: null,
 };

 // A proposed node waits for the principal's 👍 on its proposal comment
 // (node #246): a second run would post a second proposal. One the ratify
 // phase is resuming at the close (node #250) goes on to the close.
 if (row?.status === "proposed" && row.phase !== "close") {
  return { ...base, status: "refused", detail: `node #${nodeId} is proposed (comment ${row.proposalCommentId ?? "id unknown"}) — it waits for the principal's ratification` };
 }

 if (row?.status === "stop-requested") {
  return { ...base, status: "refused", detail: `node #${nodeId} was stopped by the operator — \`ranger resume-node\` restarts it` };
 }

 // Take the node as a new occupant. A run-node with no claim row (an
 // operator's manual run) gets a running row first.
 if (row === null) {
  journal.insertWorker({ nodeId, repo, root: map.root, status: "parked" });
 }
 let generation: number;
 try {
  generation = acquireGeneration(journal, nodeId, repo, ctx.generation, ctx.onGenerationBegun);
 } catch (error) {
  if (!(error instanceof FencedError)) throw error;
  journal.recordEvent("fenced", { nodeId, repo, detail: error.message });
  return { ...base, status: "refused", detail: error.message };
 }
 journal = journal.forWorker(nodeId, repo, generation);
 ctx = { ...ctx, journal };

 const recoveryScope = nodeRecoveryScope(repo, nodeId);
 const held = ctx.generation !== undefined && activeRecovery(journal, recoveryScope)?.status === "reserved" ? null : recoveryHold(journal, recoveryScope, ctx.now?.() ?? new Date());
 if (held !== null) {
  stop(journal, nodeId, repo, "parked", heldPark(journal, recoveryScope, row));
  return { ...base, status: "parked", detail: held };
 }
 if (ctx.generation === undefined && !reserveRecovery(journal, recoveryScope, { now: ctx.now?.() ?? new Date(), owner: { nodeId, repo, generation } })) {
  const park = heldPark(journal, recoveryScope, row);
  const detail = park.sentence;
  stop(journal, nodeId, repo, "parked", park);
  return { ...base, status: "parked", detail };
 }
 let observedNode: NodeResult | undefined;
 try {
  const placement = journal.workerPlacement(map, nodeId);
  // A GitLab map's graph reads run under its read gate (node #122).
  const graphToken = await graphReadToken(config, repo, token, ctx.readGate);
  const node = await (ctx.graphReadNode ?? graphNode)(
   repo,
   nodeId,
   graphToken,
   {
    // Every graph CLI call is timeout-bound — a hung soma must not leave a
    // detached worker alive holding its claim forever (round-36: the worker's
    // read/close/decisions were the last unbounded surface).
    timeoutMs: GRAPH_CALL_TIMEOUT_MS,
   },
  );
  completeRecovery(journal, recoveryScope, { operation: "graph:node", target: nodeId });
  if (!matchesPlacementBrief(node.body, placement)) throw new Error("Worker brief requires its confirmed placement");
  observedNode = node;
  // Reuse this one root read for the prompt and ledger, including a node
  // completed elsewhere. A root failure must not change that reconciliation.
  let rootReadError: unknown;
  const rootNode = await (ctx.graphReadNode ?? graphNode)(
   repo,
   String(map.root),
   graphToken,
   {
    timeoutMs: GRAPH_CALL_TIMEOUT_MS,
   },
  ).catch(error => { rootReadError = error; return undefined; });
  if (rootNode !== undefined) {
   completeRecovery(journal, recoveryScope, { operation: "graph:node", target: String(map.root) });
   ctx.onMapRootRead?.(rootNode);
  }
  if (node.status === "closed") {
   const github = ctx.github ?? lanePort(config, repo);
   const pr = await findNodePr(github, repo, node, row?.prNumber, token);
   return { ...base, ...await finishClosedElsewhere({ ...ctx, node, pr, generation }) };
  }
  if (rootNode === undefined) throw rootReadError;

  // A ratified proposal resumes at the close (node #250): the walk's ratify
  // phase saw the principal's 👍 and set the phase; no worker runs again.
  if (node.node.kind === "research" && row?.lane === "research" && row.phase === "close" && row.proposalCommentId !== null) {
   return await closeRatified(ctx, node, row.proposalCommentId, generation);
  }
  if (node.node.kind === "research") {
   return await runResearch(nodeId, ctx, node, rootNode, generation);
  }
  if (IMPLEMENT_KINDS.has(node.node.kind)) {
   return await runImplementNode(nodeId, ctx, node, rootNode, generation, graphToken);
  }
  const detail = `node #${nodeId} is kind '${node.node.kind}' — ranger walks research and task/build nodes only (design §3).`;
  journal.recordEvent("refused", { nodeId, repo, detail });
  stop(journal, nodeId, repo, "parked", humanRecovery(journal, nodeId, repo, plainPark(detail)));
  return { ...base, status: "refused", detail };
 } catch (caught) {
  let error = caught;
  const current = journal.getWorker(nodeId, repo);
  if (current?.generation !== generation || current.status === "stop-requested") {
   const detail = error instanceof FencedError ? error.message :
    `node ${nodeId}: generation ${generation} superseded or stopped; fenced before recording outcome`;
   journal.recordEvent("fenced", { nodeId, repo, detail });
   return { ...base, status: "refused", detail };
  }
  if (observedNode?.node.kind === "research" && !(error instanceof FencedError) && !(error instanceof ProgressConflict) && !(error instanceof OperationFailure)) {
   try {
    const failure = await preserveResearchProgress(ctx, observedNode, generation, error instanceof GitSafetyError ? error.message : undefined);
    if (failure !== null) error = new ParkSignal(`${error instanceof Error ? error.message : String(error)}\n${failure}`, parkCause(error));
   } catch (preservationError) { error = preservationError; }
  }
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof FencedError) {
   // A newer occupant owns the row — leave it untouched.
   journal.recordEvent("fenced", { nodeId, repo, detail: detail.slice(0, 400) });
   return { ...base, status: "refused", detail };
  }
  if (error instanceof BudgetDeferral) {
   journal.assertGeneration(nodeId, repo, generation, "record a budget deferral");
   journal.recordEvent("transient", { nodeId, repo, detail: detail.slice(0, 400) });
   stop(journal, nodeId, repo, "failed", plainPark(detail));
   return { ...base, status: "failed", detail };
  }
  journal.recordEvent("refused", {
   nodeId,
   repo,
   detail: journalOutcome(detail),
  });
  if (error instanceof OperationFailure) {
   failNode(config, journal, { nodeId: nodeId, repo: repo, detail: detail, outcome: error.outcome, now: ctx.now?.() ?? new Date() });
   return { ...base, status: error.outcome.kind === "code" ? "failed" : "parked", detail: journal.getWorker(nodeId, repo)?.outcome ?? detail };
  }
  if (error instanceof ParkSignal) {
   stop(journal, nodeId, repo, "parked", humanRecovery(journal, nodeId, repo, { sentence: detail, reason: error.reason }));
   return { ...base, status: "parked", detail };
  }
  failNode(config, journal, { nodeId: nodeId, repo: repo, detail: detail, outcome: failureOutcome(error), now: ctx.now?.() ?? new Date() });
  return { ...base, status: "parked", detail: journal.getWorker(nodeId, repo)?.outcome ?? detail };
 }
}

/** Ratification route for a task/build node (design §3 + the #23 ruling). */
function ratifyFor(
 node: NodeResult,
 map: RangerMapConfig,
 botIdentity: string,
 principal: string | undefined,
): "auto" | "merge" | string {
 if (map.walk !== "full") {
  return `map ${map.repo} is walk: ${map.walk} — only walk: full maps get the implement lane (node #9)`;
 }
 if (node.node.autonomy === "auto") return "auto";
 if (node.node.autonomy === "propose") {
  if (!principalFiled(node, botIdentity, principal)) {
   return `node #${node.ref.id} was filed by ${botIdentity} — ranger never walks work it minted (node #9)`;
  }
  return "merge";
 }
 return `node #${node.ref.id} is ${node.node.autonomy} — it waits for the principal (design §3)`;
}

function refuseLocalFallback(): never {
 throw new GitSafetyError("SSH worker cannot fall back to local execution");
}

async function prepareSshWorker(ctx: RunNodeContext, nodeId: string, generation: number, lane: "implement" | "research") {
 const { config, map, journal } = ctx;
 const { checks, substrate } = await nodePreflight({ config, map, lane, requiresModel: true, probe: ctx.endpointProbe });
 if (substrate === undefined) throw new GitSafetyError("SSH preflight selected no substrate");
 const repo = map.repo;
 completeRecoveryChecks(journal, nodeRecoveryScope(repo, nodeId), checks, { nodeId, repo, generation });
 journal.updateWorker(nodeId, repo, { substrate });
 journal.recordEvent("worker-start", { nodeId, repo, detail: `substrate ${substrate} (SSH worker)` });
 return substrate;
}

/** What every implement session of a node shares; runSession adds the substrate. */
type SessionScope = Omit<ImplementContext, "workerRun" | "substrate" | "model" | "excludedSubstrates">;

/**
 * One worker session (node #45): select its substrate (leaving out those
 * capped in this run), record the worker-start event, run the implement lane.
 */
async function runSession(
 ctx: RunNodeContext,
 nodeId: string,
 session: SessionScope,
 capped: ReadonlySet<SubstrateName>,
): Promise<ImplementOutcome> {
 const { journal } = session;
 if (session.map.workerBackend?.kind === "ssh") {
  const substrate = await prepareSshWorker(ctx, nodeId, session.generation, "implement");
  return runImplement({
   ...session,
   workerSource: "model",
   workerRun: refuseLocalFallback,
   substrate,
   excludedSubstrates: capped,
  });
 }
 const envCmd = envWorkerOverride(ctx);
 const pinned = workerSource(ctx) === "model" && capped.size === 0 ? pinnedNodeSubstrate(journal, session.map.repo, nodeId, session.generation) : undefined;
 const { substrate, chosenOn } = pinned !== undefined ? { substrate: pinned, chosenOn: "pinned by owned dispatch preflight" } :
  envCmd === undefined
   ? await selectBuildSubstrate(ctx, capped)
   : { substrate: undefined, chosenOn: "RANGER_WORKER_CMD override; its heads count as Pi-written" };
 if (substrate === null) throw new BuildQuotaWait(`Build waiting for quota: substrates.builds leaves out Pi (${chosenOn})`);
 const workerCmd = envCmd ?? resolveWorkerCommand(ctx, substrate as SubstrateName, session.canonical);
 // The pinned model (node #60), only when ranger built the command from its
 // config: an operator's or a test's command carries no model ranger knows.
 const model =
  envCmd === undefined && ctx.workerCommand === undefined && substrate !== undefined
   ? workerModelFor(substrate, ctx.config)
   : null;
 journal.updateWorker(nodeId, session.map.repo, { substrate: substrate ?? null });
 journal.recordEvent("worker-start", {
  nodeId,
  repo: session.map.repo,
  detail: `substrate ${substrate ?? "unknown"}${model === null ? "" : ` (${describeWorkerModel(model)})`} (${chosenOn}), command: ${workerCmd[0]}`.slice(0, 400),
 });
 return runImplement({
  ...session,
  workerSource: workerSource(ctx),
  workerRun: async (p: string, opts: RunOptions) => {
   if (ctx.map.reachable !== undefined || (workerSource(ctx) === "model" && substrate !== undefined)) {
    const dependency = await requireReachable(ctx.map.reachable, ctx.endpointProbe);
    const model = workerSource(ctx) === "model" ? await requireEndpoint(ctx.config, substrate ?? "claude", undefined, ctx.endpointProbe, ctx.endpointLookup) : undefined;
    completeRecoveryChecks(journal, nodeRecoveryScope(ctx.map.repo, nodeId), [dependency, model].filter(check => check !== undefined), { nodeId, repo: ctx.map.repo, generation: session.generation });
   }
   return ctx.worker === undefined ? runCmd(workerCmd[0], [...workerCmd.slice(1), p], opts) : ctx.worker(p, opts);
  },
  substrate,
  model: model?.model,
  excludedSubstrates: capped,
 });
}

async function runImplementNode(
 nodeId: string,
 ctx: RunNodeContext,
 node: NodeResult,
 rootNode: NodeResult,
 generation: number,
 graphToken: ResolvedToken,
): Promise<RunNodeOutcome> {
 const { config, map, token, botIdentity, journal } = ctx;
 const repo = map.repo;
 const base: RunNodeOutcome = { nodeId, repo, status: "skipped", detail: "", workerExit: null };

 const ratify = ratifyFor(node, map, botIdentity, principalLoginForRepo(config, repo));
 if (ratify !== "auto" && ratify !== "merge") {
  journal.recordEvent("refused", { nodeId, repo, detail: ratify });
  stop(journal, nodeId, repo, "parked", humanRecovery(journal, nodeId, repo, plainPark(ratify)));
  return { ...base, status: "refused", detail: ratify };
 }
 const readOnlyToken = sageAppInstallation(config, repo) === undefined ? ctx.readOnlyToken ?? resolveReadOnlyToken(config, repo).token : undefined;

 const canonical = canonicalDir(config, map);
 const slug = slugify(node.node.title);
 const branch = implementBranchFor(node.node, worktreeBranch(nodeId, slug));
 const start = await trustedStart(ctx, nodeId, node.node.title, canonical, async () => {
  const credential = gitCredential(repo, token);
  await fastForwardCanonical(canonical, map.base, credential);
  return bootstrapWorktree(canonical, nodeId, slug, credential, branch, map.base);
 });
 if ("parked" in start) return start.parked;
 const { worktree } = start;
 journal.updateWorker(nodeId, repo, { worktree, lane: "implement" });

 // Substrate selection (node #45), re-run at every session start. A session
 // that hits its substrate's limit is not a failure: the substrate is marked
 // capped and the node resumes in this supervisor on the next eligible one,
 // re-deriving its phase from GitHub (F2). Build and review selection both
 // leave out the substrates capped in this run and Pi never caps, so each
 // strong substrate caps at most once and the loop ends on Pi or a BuildQuotaWait.
 const session: SessionScope = {
  config: ctx.wallClockMin === undefined
   ? config
   : { ...config, workers: { ...config.workers, wallClockMin: ctx.wallClockMin } },
  map,
  token,
  readOnlyToken,
  graphToken,
  botIdentity,
  commitAuthor: ctx.commitAuthor,
  journal,
  node,
  rootNode,
  canonical,
  worktree,
  branch,
  generation,
  ratify,
  // One temp journal per run-node session (node #66): the worker and the
  // repo commands share it, and it is never the live one.
  sessionJournal: sessionJournalPath(),
  shellRun: ctx.shellRun,
  testBackend: ctx.testBackend,
  workerTransport: ctx.workerTransport,
  github: ctx.github,
  reviewer: ctx.reviewer,
  sageAppFetch: ctx.sageAppFetch,
  viewsDependencies: ctx.viewsDependencies,
  hostLoad: ctx.hostLoad,
  quietHost: ctx.quietHost,
  announce: ctx.announce,
  fixNode: ctx.fixNode,
  mergeablePoll: ctx.mergeablePoll,
  ciSettle: ctx.ciSettle,
  releases: ctx.releases,
  substrateReaders: resolveReaders(ctx),
  now: ctx.now,
 };
 const capped = new Set<SubstrateName>();
 let outcome: ImplementOutcome;
 for (;;) {
  try {
   outcome = await runSession(ctx, nodeId, session, capped);
   const cap = outcome.substrateCapped;
   if (cap === undefined || capped.has(cap.substrate)) break;
   await handleSubstrateCap(ctx, { nodeId, generation, worktree, branch }, cap, outcome, capped);
  } catch (error) {
   if (error instanceof HostLoadPark) return hostLoadParkRun(ctx, nodeId, node.node.title, error.message);
   if (error instanceof ReviewRateLimitWait || error instanceof BuildQuotaWait) return queuedWaitRun(ctx, nodeId, generation, error.message);
   if (error instanceof ParkSignal || error instanceof GitSafetyError) {
    return parkRun(ctx, nodeId, node.node.title, { sentence: error.message, reason: parkCause(error) });
   }
   throw error;
  }
 }

 if (outcome.graphClosureReconciled) return { ...base, ...outcome };

 switch (outcome.status) {
  case "released":
   finish(journal, nodeId, repo, "released", outcome.detail);
   break;
  case "success":
   journal.resetDeadman();
   finish(journal, nodeId, repo, "success", outcome.detail);
   break;
  case "awaiting-merge":
   completeRecovery(journal, nodeRecoveryScope(repo, nodeId));
   journal.resetDeadman();
   // The row already says awaiting-merge; the supervisor exits, so its PID goes.
   journal.updateWorker(nodeId, repo, { pid: null });
   break;
  case "parked":
  case "refused":
   journal.recordEvent("refused", { nodeId, repo, detail: outcome.detail.slice(0, 400) });
   stop(journal, nodeId, repo, "parked", humanRecovery(journal, nodeId, repo, { sentence: outcome.detail, reason: outcome.reason ?? OTHER }));
   break;
  default:
   journal.recordEvent("refused", { nodeId, repo, detail: outcome.detail.slice(0, 400) });
   // Backstop: a capped failure never counts (node #45), even if it ends the
   // run; a transient GitHub error is left for the sweep (failNode).
   if (outcome.substrateCapped !== undefined) stop(journal, nodeId, repo, "failed", { sentence: outcome.detail, reason: { kind: "substrate-capped" } });
   else failNode(config, journal, { nodeId: nodeId, repo: repo, detail: outcome.detail, reason: outcome.reason, outcome: outcome.failureOutcome, now: ctx.now?.() ?? new Date() });
 }
 const recovering = outcome.substrateCapped === undefined && outcome.failureOutcome !== undefined && outcome.failureOutcome.kind !== "code";
 return {
  ...base,
  status: recovering ? "parked" : outcome.status,
  detail: recovering ? journal.getWorker(nodeId, repo)?.outcome ?? outcome.detail : outcome.detail,
  workerExit: outcome.workerExit,
  close: outcome.close,
  prNumber: outcome.prNumber,
 };
}

/** Park the run: the event, the terminal row, the card. The claim stays. */
function humanRecovery(journal: Journal, nodeId: string, repo: string, park: StatedPark): Park {
 const scope = nodeRecoveryScope(repo, nodeId);
 const state = activeRecovery(journal, scope);
 if (state === null || state.status === "complete") return park;
 return recoveryPark(recordRecovery(journal, scope, { kind: "human", operation: "human-decision", evidence: park.sentence,
  action: "resolve the human decision, then resume-node --reset-recovery" }), park.reason);
}

async function parkRun(
 ctx: RunNodeContext,
 nodeId: string,
 title: string,
 park: StatedPark,
): Promise<RunNodeOutcome> {
 const repo = ctx.map.repo;
 const detail = park.sentence;
 ctx.journal.recordEvent("parked", { nodeId, repo, detail: journalOutcome(detail) });
 stop(ctx.journal, nodeId, repo, "parked", humanRecovery(ctx.journal, nodeId, repo, park));
 await parkCard(ctx.map, nodeId, title, detail);
 return { nodeId, repo, status: "parked", detail, workerExit: null };
}

/**
 * Supervisor tests that failed, and failed again on a retry that ran on a
 * busy host (node #297): the run ends `failed` with the outcome naming the
 * load and the failing tests, and a resume is queued for the map's implement
 * lane that the walk starts only once the host is quiet. Not counted toward
 * the dead-man switch: the host failed, not a worker (2026-10-14: three load
 * flakes tripped it at 4 and stopped the queue until `resume-run`).
 */
async function hostLoadParkRun(
 ctx: RunNodeContext,
 nodeId: string,
 title: string,
 detail: string,
): Promise<RunNodeOutcome> {
 const { journal, map } = ctx;
 const repo = map.repo;
 journal.recordEvent("parked", { nodeId, repo, detail: detail.slice(0, 400) });
 stop(journal, nodeId, repo, "failed", { sentence: detail, reason: { kind: "host-load" } });
 journal.enqueueResume({ nodeId, repo, root: map.root, lane: implementLane(map), reason: "host-load" });
 await parkCard(map, nodeId, title, detail, HOST_LOAD_FOOTER);
 return { nodeId, repo, status: "failed", detail, workerExit: null };
}

function queuedWaitRun(ctx: RunNodeContext, nodeId: string, generation: number, detail: string): RunNodeOutcome {
 const { journal, map } = ctx;
 const repo = map.repo;
 const owner = { nodeId, repo, generation };
 journal.recoveryTransaction(owner, () => {
  journal.recordEvent("transient", { nodeId, repo, detail: journalOutcome(detail) });
  refundRecoveryReservation(journal, nodeRecoveryScope(repo, nodeId), { owner });
  stop(journal, nodeId, repo, "failed", plainPark(detail));
  journal.enqueueResume({ nodeId, repo, root: map.root, lane: implementLane(map) }, ctx.now?.() ?? new Date());
 });
 return { nodeId, repo, status: "failed", detail, workerExit: null };
}

const HOST_LOAD_FOOTER = "A resume is queued: the walk starts it once the host is quiet and the lane is free. `ranger resume-node` starts it now.";

/**
 * The run-node's start (node #81): ensure the canonical checkout, check its
 * git state against the known-good record before the first git call that
 * carries the write credential, then add the node's worktree and refresh
 * the record. A checkout this run cloned holds git's own fresh state, which
 * becomes the record. Parks the run on a refusal, and when the state cannot
 * be read to vet it (`GitSafetyError`: an entry name that is not UTF-8, a
 * config listing that fails): that is the checkout's state, not a crash, so
 * it never counts toward the dead-man switch (sage round 5 on node #86).
 * A failed fetch or worktree add stays a failure.
 */
async function trustedStart(
 ctx: RunNodeContext,
 nodeId: string,
 title: string,
 canonical: string,
 addWorktree: () => Promise<string>,
): Promise<{ state: GitState; worktree: string } | { parked: RunNodeOutcome }> {
 const { journal, map, token } = ctx;
 const vetting = async <T>(read: () => T | Promise<T>): Promise<T | { parked: RunNodeOutcome }> => {
  try {
   return await read();
  } catch (error) {
   if (!(error instanceof GitSafetyError)) throw error;
   return { parked: await parkRun(ctx, nodeId, title, plainPark(error.message)) };
  }
 };
 const cloned = await bootstrapCanonical(canonical, map.repo, gitCredential(map.repo, token));
 const trust = await vetting(() =>
  cloned ? trustFreshClone(journal, canonical) : checkKnownGood(journal, canonical, { repo: map.repo, nodeId }),
 );
 if ("parked" in trust) return trust;
 if (isRefusal(trust)) return { parked: await parkRun(ctx, nodeId, title, plainPark(tamperOutcome(trust, canonical, mapKey(map)))) };
 const worktree = await addWorktree();
 const recorded = await vetting(() => recordIfUnchanged(journal, canonical, trust.state, "worktree created"));
 if (recorded !== undefined) return recorded;
 return { state: trust.state, worktree };
}

/** The park card's text, through the shared card renderer (node #239). */
export function parkCardText(
 map: { repo: string; root: number },
 nodeId: string,
 title: string,
 detail: string,
 footer = "Parked work waits for you: `ranger resume-node`, or take it in a session.",
): string {
 return renderCard({
  emoji: "⏸️",
  status: "parked",
  nodeId,
  title,
  meta: [`map: ${mapKey(map)}`],
  body: detail,
  footer: [footer],
 });
}

/** Best-effort park card: the journal + digest still carry the park when Discord fails. */
async function parkCard(
 map: RangerMapConfig,
 nodeId: string,
 title: string,
 detail: string,
 footer?: string,
): Promise<void> {
 try {
  await DiscordAnnouncer.fromMap(map).post(
   parkCardText(map, nodeId, title, detail, footer),
   `park card for #${nodeId}`,
  );
 } catch {
  /* the parked row and its event are the durable record */
 }
}

async function resolveCommit(canonical: string, ref: string): Promise<string | null> {
 const head = await safeGit(["--no-replace-objects", "rev-parse", "--verify", `${ref}^{commit}`], { cwd: canonical });
 return head.code === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : null;
}

async function resolveBranchSha(canonical: string, branch: string): Promise<string | null> {
 return resolveCommit(canonical, `refs/heads/${branch}`);
}

/**
 * Run one research node to completion: worktree → prompt → worker → gated
 * close → decisions --write.
 */
async function runResearch(
 nodeId: string,
 ctx: RunNodeContext,
 node: NodeResult,
 rootNode: NodeResult,
 generation: number,
): Promise<RunNodeOutcome> {
 const { config, map, token, botIdentity, journal } = ctx;
 const repo = map.repo;
 const base: RunNodeOutcome = { nodeId, repo, status: "skipped", detail: "", workerExit: null };
 const fence = (action: string) => journal.assertGeneration(nodeId, repo, generation, action);

 const ratify = researchRatifyFor(node, rootNode, ctx);
 if (ratify !== "auto" && ratify !== "propose") {
  journal.recordEvent("refused", { nodeId, repo, detail: ratify });
  stop(journal, nodeId, repo, "parked", humanRecovery(journal, nodeId, repo, plainPark(ratify)));
  return { ...base, status: "refused", detail: ratify };
 }

 journal.recordEvent("worker-start", {
  nodeId,
  repo,
  detail: "worktree bootstrap",
 });
 const canonical = canonicalDir(config, map);
 const slug = slugify(node.node.title);
 const branch = researchBranchFor(node.node);
 // The supervisor cuts the findings branch itself (`--no-track`), as the
 // implement lane does: a worker that ran `git checkout -b <branch>
 // origin/<base>` wrote `branch.<branch>.remote` + `.merge` into the SHARED
 // config, which the tamper check refuses at the vetted push (soma #782, #783).
 // A findings branch that already exists before any base is recorded is
 // unexplained state, read before the worktree add can create it.
 let preexisting: string | null = null;
 const start = await trustedStart(ctx, nodeId, node.node.title, canonical, async () => {
  if (journal.getWorker(nodeId, repo)?.researchBaseSha == null) preexisting = await resolveBranchSha(canonical, branch);
  return bootstrapWorktree(canonical, nodeId, slug, gitCredential(repo, token), branch, map.base);
 });
 if ("parked" in start) return start.parked;
 const { worktree } = start;

 journal.recordEvent("worker-start", {
  nodeId,
  repo,
  detail: `worktree ${worktree}, branch ${branch}`,
 });
 journal.updateWorker(nodeId, repo, { worktree, lane: "research" });

 // An adopted worktree (a crashed run's, or one cut before the supervisor
 // owned the findings branch) can sit on another branch; the prompt promises
 // the findings branch is checked out, so anything else parks.
 const checkedOut = await safeGit(["symbolic-ref", "--short", "HEAD"], { cwd: worktree, timeoutMs: 10_000 });
 if (checkedOut.code !== 0 || checkedOut.stdout.trim() !== branch) {
  throw new ParkSignal(`research worktree ${worktree} has ${checkedOut.code === 0 ? checkedOut.stdout.trim() : "a detached HEAD"} checked out, not ${branch}; operator intervention required`);
 }

 // Record the base before any network call: the branch now exists, and a
 // retry after a failed PR lookup must not read it as unexplained state.
 let baseSha = journal.getWorker(nodeId, repo)?.researchBaseSha ?? null;
 const freshBase = baseSha === null;
 let recoveredFindings = false;
 if (baseSha === null) {
  if (preexisting !== null) {
   throw new ParkSignal(`research pre-worker base is missing for ${branch}; operator intervention required`);
  }
  baseSha = await resolveBranchSha(canonical, branch);
  if (baseSha === null) {
   throw new GitSafetyError(`cannot resolve research pre-worker base for node #${nodeId}`);
  }
  const base = await safeGit(["merge-base", `origin/${map.base}`, baseSha], { cwd: worktree, timeoutMs: 10_000 });
  if (base.code !== 0) throw new GitSafetyError(`cannot reconstruct research base for ${branch}: ${base.stderr.trim()}`);
  if (base.stdout.trim() !== baseSha) {
   await assertResearchFindingsOnly(canonical, base.stdout.trim(), baseSha);
   baseSha = base.stdout.trim();
   recoveredFindings = true;
  }
  fence("record research base");
  journal.updateWorker(nodeId, repo, { researchBaseSha: baseSha });
 }
 const progress = { journal, map, node, canonical, worktree, branch, generation, token, config, github: ctx.github };
 await reconcileNodeProgress(progress, await progressRemote(progress));
 const recovered = await resolveBranchSha(canonical, branch);
 if (recovered !== null && recovered !== baseSha && existsSync(join(worktree, "findings.md"))) {
  await assertResearchFindingsOnly(canonical, baseSha, recovered);
  recoveredFindings = true;
 }
 const checkpoint = nodeCheckpoint(progress);
 const finishedResearch = checkpoint?.sha === recovered && checkpoint.evidence.some(evidence => evidence.kind === "research-worker" && evidence.result === "passed");

 const github = ctx.github ?? lanePort(config, repo);
 const recorded = journal.getWorker(nodeId, repo)?.prNumber ?? null;
 const existingPr = recorded === null
  ? await github.findPrByHead(repo, branch, token)
  : await github.getPr(repo, recorded, token);
 // A draft for a branch cut only now was opened by something else.
 if (freshBase && !recoveredFindings && existingPr !== null) {
  throw new ParkSignal(`research pre-worker base is missing for ${branch}; operator intervention required`);
 }
 let sha: string;

 // A retry after the draft was opened resumes its CI/close tail, without
 // asking a worker to recreate an existing findings branch.
 if (!finishedResearch) {
  const ssh = map.workerBackend?.kind === "ssh";
  const prompt = assembleResearchPrompt({
   repo,
   node: {
    id: node.ref.id,
    title: node.node.title,
    body: node.body ?? "",
    kind: node.node.kind,
    autonomy: node.node.autonomy,
    checkpointId: node.node.checkpointId,
    url: node.url,
   },
   map: { title: rootNode.node.title, body: rootNode.body ?? "" },
   branch,
   worktree: ssh ? "/work/repo" : worktree,
   remoteWorker: ssh,
   botIdentity,
  });

  const wallClockMs =
   (ctx.wallClockMin ?? config.workers.wallClockMin) * 60_000;
  const localRun = ssh ? refuseLocalFallback : ctx.worker ?? ((p: string, opts: RunOptions) => {
   const workerCmd = ctx.workerCommand ?? defaultWorkerCommand();
   return runCmd(workerCmd[0], [...workerCmd.slice(1), p], opts);
  });
  const workerRun = workerRunFor(
   { map, config, worktree, commitAuthor: ctx.commitAuthor, workerRun: localRun, workerTransport: ctx.workerTransport },
   { recordedBase: recovered ?? baseSha, fetchedBaseTip: null, sshFence: { nodeId, journal, generation, fence, lane: "research" } },
  );

  // The run-node start check vetted this state against the known-good one.
  const snapshot = start.state.hash;
  if (ssh) await prepareSshWorker(ctx, nodeId, generation, "research");
  else {
   const dependency = await requireReachable(map.reachable, ctx.endpointProbe);
   const model = workerSource(ctx) === "model" ? await requireEndpoint(config, "claude", undefined, ctx.endpointProbe, ctx.endpointLookup) : undefined;
   completeRecoveryChecks(journal, nodeRecoveryScope(repo, nodeId), [dependency, model].filter(check => check !== undefined), { nodeId, repo, generation });
  }
  fence("spawn the worker");
  const workerResult = await workerRun(prompt, {
   cwd: worktree,
   timeoutMs: wallClockMs,
   nice: config.workers.niceness,
   env: workerEnv(config, repo, sessionJournalPath(), ctx.commitAuthor),
   processGroup: true,
   onSpawn: (pgid) => journal.updateWorker(nodeId, repo, { workerPgid: pgid }),
  });
  journal.updateWorker(nodeId, repo, { workerPgid: null });
  const log = saveWorkerLog(journal.path, repo, nodeId, generation, "research pass", workerResult);
  const stopped = hookStopReason(workerResult.stdout);
  if (stopped !== null) {
   throw new ParkSignal(policyBlockedOutcome({ pass: "research pass", reason: stopped, log }), { kind: "policy-blocked" });
  }

  if (workerResult.code !== 0) {
   const detail = `worker exited ${workerResult.code}: ${workerResult.stderr.trim() || workerResult.stdout.trim().slice(0, 500)} (worker log: ${log})`;
   const head = await resolveBranchSha(canonical, branch);
   if (head !== null && head !== baseSha) await checkpointNode(progress, { sha: head,
    evidence: { sha: head, kind: "research-worker", result: "failed", detail: `research worker exited ${workerResult.code}` } });
   return failResearch(detail, workerResult.code, undefined, workerOutcome(workerResult, "research-worker", ssh ? "model" : workerSource(ctx)));
  }

  // Research SOP tail: findings must exist on the worktree.
  const findingsPath = join(worktree, "findings.md");
  if (!existsSync(findingsPath)) {
   const detail = `worker succeeded but wrote no findings.md at ${findingsPath} — the close would be hollow, so ranger refuses to close. (worker log: ${log})`;
   return failResearch(detail, 0, undefined, { kind: "code", operation: "research-findings", evidence: detail, action: "write findings.md before retrying" });
  }

  journal.resetDeadman();

  // The VETTED PUSH (round-38 security blocker): the worker itself never sees
  // the machine write PAT — it COMMITS locally on the research branch but does
  // NOT push. The SUPERVISOR performs the single push of exactly the branch the
  // close gate probes, with hooks disabled and the git config checked against
  // the pre-worker snapshot (#23: the worker shares the canonical .git).
  try {
   await assertGitUntouched(canonical, snapshot);
   const head = await resolveBranchSha(canonical, branch);
   if (head === null) {
    throw new GitSafetyError(`research findings branch ${branch} is missing from the canonical checkout`);
   }
   sha = head;
   await assertResearchFindingsOnly(canonical, baseSha, sha);
   await checkpointNode(progress, { sha, evidence: { sha, kind: "research-worker", result: "passed", detail: "research worker exited 0 with accepted findings-only committed source" } });
   fence("push");
   const vetted = await vettedPush({
    worktree,
    canonical,
    branch,
    credential: gitCredential(repo, token),
    configSnapshot: snapshot,
    source: sha,
   });
   recordKnownGood(journal, canonical, vetted, "vetted push");
   await checkpointNode(progress, { sha, preservedSha: sha, durabilityError: null });
  } catch (error) {
   if (error instanceof FencedError) throw error;
   const detail = `research branch push failed (${branch}): ${error instanceof Error ? error.message : String(error)}`;
   return failResearch(detail, 0, error instanceof GitSafetyError ? error.message : undefined, failureOutcome(error, "research-push"));
  }
 } else {
  const head = await resolveBranchSha(canonical, branch);
  if (head === null) {
   throw new ParkSignal(`research findings branch ${branch} is missing from the canonical checkout`);
  }
  sha = head;
  await assertResearchFindingsOnly(canonical, baseSha, sha);
 }
 await confirmPreservedProgress(progress, sha);
 const findings = await safeGit(["--no-replace-objects", "show", `${sha}:findings.md`], { cwd: canonical });
 if (findings.code !== 0 || findings.stdout.trim().length === 0) {
  throw new ParkSignal(`research findings.md is missing or empty at ${sha}`);
 }
 const evidence = await researchCi({
  ...ctx.researchCiTiming,
  repo, branch, base: map.base, sha, nodeId, token, pr: existingPr, github, fence,
  recordPr: (pr) => {
   journal.updateWorker(nodeId, repo, { prNumber: pr.iid });
   if (existingPr === null) {
    journal.recordEvent("pr-opened", { nodeId, repo, detail: `research draft ${changeRequestLabel(repo, pr.iid)} ${pr.webUrl}` });
   }
  },
 });
 await checkpointNode(progress, { sha, phase: "close", evidence: { sha, kind: "research-ci", result: "passed", detail: `${evidence.ci} (${evidence.check.runName})` } });
 journal.recordEvent("ci-passed", { nodeId, repo, detail: `research ${evidence.ci} (${evidence.check.runName})` });
 if (ratify === "propose") {
  return await proposeResearch(ctx, node, {
   base: { ...base, workerExit: existingPr === null ? 0 : null },
   fence,
   canonical,
   body: proposalBody({
    repo,
    nodeId,
    findings: findings.stdout.trim(),
    branch,
    sha,
    draftUrl: evidence.pr.webUrl,
    ci: `${ciRunNoun(repo)} ${evidence.ci}`,
   }),
  });
 }
 const resolution = `${findings.stdout.trim()}\n\nResearch CI evidence: draft ${evidence.pr.webUrl}, ${ciRunNoun(repo)} ${evidence.ci}.`;
 const resolutionFile = join(tmpdir(), `ranger-close-${fileStemFor(repo, nodeId)}.md`);
 writeFileSync(resolutionFile, resolution, "utf8");

 // The close gate's ungated probes (git-ref-exists / artifact-exists) resolve
 // against the close runner's cwd — the probe tree is bounded to that tree
 // (DD-16 Amendment A containment). The findings branch lives in the canonical
 // checkout (a linked worktree's branch is a ref there), so the close must run
 // FROM the canonical checkout, not this supervisor's cwd. Found live on node
 // #19: the first close was refused because the probe resolved against the
 // walk's working tree. Design §4 / node #9: probes run in the canonical
 // checkout.
 const probeCwd = canonical;
 await refreshCloseProbeRefs(canonical, node.node.probes, repo, gitCredential(repo, token));
 fence("close the node");
 const close = await graphClose(
  repo,
  nodeId,
  botIdentity,
  token,
  {
   resolutionFile,
   gist: gistFrom(resolution),
   checkpointId: node.node.checkpointId,
   ci: evidence.ci,
  },
  { cwd: probeCwd, timeoutMs: closeTimeoutForNode(node) },
 );

 if (close.closed) {
  journal.recordEvent("closed", {
   nodeId,
   repo,
   detail: close.detail.slice(0, 400),
  });
  // graphDecisions is a best-effort map-level index re-projection AFTER a
  // confirmed close — its failure must NOT leave the worker row "running"
  // with no terminal outcome (round-38 review): the node IS closed (the
  // graph binds the resolution), so the worker is finalized as terminal
  // success regardless, with the decisions failure surfaced loudly in the
  // event log instead of silently dropping it. A failed write records
  // decisions-failed only, never decisions-written too (node #108).
  try {
   fence("write decisions");
   await graphDecisions(repo, String(map.root), token, {
    cwd: probeCwd,
    timeoutMs: GRAPH_CALL_TIMEOUT_MS,
   });
   journal.recordEvent("decisions-written", {
    nodeId,
    repo,
    detail: "decisions --write after confirmed close",
   });
  } catch (decisionsError) {
   const detail = `decisions --write FAILED after close: ${decisionsError instanceof Error ? decisionsError.message : String(decisionsError)}`;
   journal.recordEvent("decisions-failed", {
    nodeId,
    repo,
    detail: detail.slice(0, 400),
   });
  }
  finish(journal, nodeId, repo, "success", close.detail);
  return {
   ...base,
   status: "success",
   detail: close.detail.slice(0, 400),
   workerExit: existingPr === null ? 0 : null,
   close,
  };
 }

 return parkResearchClose(ctx, nodeId, close, 0);

 async function failResearch(detail: string, workerExit: number, refusal?: string, outcome?: OperationOutcome): Promise<RunNodeOutcome> {
  const failure = await preserveResearchProgress(ctx, node, generation, refusal);
  if (failure !== null) {
   if (outcome !== undefined && outcome.kind !== "code") throw new OperationFailure({ ...outcome, evidence: `${detail}\n${failure}` });
   throw new ProgressConflict(`${detail}\n${failure}`);
  }
  journal.recordEvent("refused", { nodeId, repo, detail });
  failNode(config, journal, { nodeId: nodeId, repo: repo, detail: detail, outcome: outcome ?? (workerExit === 0 ? { kind: "human", operation: "research-policy", evidence: detail, action: "resolve the research refusal before resuming" } : processOutcome({ code: workerExit }, "research-worker")) });
  const parked = journal.getWorker(nodeId, repo)?.status === "parked";
  return { ...base, status: parked ? "parked" : "failed", detail: parked ? activeRecoveryReason(journal, nodeRecoveryScope(repo, nodeId)) : detail, workerExit };
 }
}

async function preserveResearchProgress(ctx: RunNodeContext, node: NodeResult, generation: number, refusal?: string): Promise<string | null> {
 const worktree = ctx.journal.getWorker(node.ref.id, ctx.map.repo)?.worktree;
 if (worktree == null) return null;
 return preserveNodeProgress({ journal: ctx.journal, map: ctx.map, node, generation, worktree,
  canonical: canonicalDir(ctx.config, ctx.map), branch: researchBranchFor(node.node), token: ctx.token }, refusal);
}

function parkResearchClose(ctx: RunNodeContext, nodeId: string, close: CloseResult, workerExit: number | null): RunNodeOutcome {
 const { config, journal, map } = ctx;
 const repo = map.repo;
 const status = close.timedOut === true ? "parked" : "refused";
 journal.recordEvent(status, { nodeId, repo, detail: close.detail.slice(0, 400) });
 if (status === "refused") countFailure(config, journal, repo);
 stop(journal, nodeId, repo, "parked", plainPark(close.detail));
 return { nodeId, repo, status, detail: close.detail, workerExit, close };
}

/**
 * The resume-for-close of a ratified proposal (node #250, ruling D9): `soma
 * graph close --proposal-comment` under the machine account, from the
 * canonical checkout so the probes resolve there, with no LLM session. Soma
 * reuses the proposal's body as the resolution and records the principal's
 * 👍 as `approved` evidence. A refused close parks, as the research close does.
 */
async function closeRatified(
 ctx: RunNodeContext,
 node: NodeResult,
 commentId: string,
 generation: number,
): Promise<RunNodeOutcome> {
 const { config, map, token, botIdentity, journal } = ctx;
 const repo = map.repo;
 const nodeId = node.ref.id;
 const base: RunNodeOutcome = { nodeId, repo, status: "skipped", detail: "", workerExit: null };
 // run-node's write gate already refused the principal; the close is checked again (D4).
 assertNotPrincipal(config, botIdentity, repo);
 const canonical = canonicalDir(config, map);
 journal.assertGeneration(nodeId, repo, generation, "close the ratified proposal");
 await refreshCloseProbeRefs(canonical, node.node.probes, repo, gitCredential(repo, token));
 const close = await graphClose(repo, nodeId, botIdentity, token, {
  proposalComment: commentId,
  checkpointId: node.node.checkpointId,
 }, { cwd: canonical, timeoutMs: closeTimeoutForNode(node) });
 if (!close.closed) {
  return parkResearchClose(ctx, nodeId, close, null);
 }
 journal.recordEvent("closed", { nodeId, repo, detail: `ratified proposal comment ${commentId}: ${close.detail}`.slice(0, 400) });
 try {
  journal.assertGeneration(nodeId, repo, generation, "write decisions");
  await graphDecisions(repo, String(map.root), token, { cwd: canonical, timeoutMs: GRAPH_CALL_TIMEOUT_MS });
  journal.recordEvent("decisions-written", { nodeId, repo, detail: "decisions --write after the ratified close" });
 } catch (error) {
  if (error instanceof FencedError) throw error;
  journal.recordEvent("decisions-failed", {
   nodeId,
   repo,
   detail: `decisions --write FAILED after close: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400),
  });
 }
 finish(journal, nodeId, repo, "success", close.detail);
 // The proposal card closes with the node; a failed edit is retried by the
 // closure sweep, which picks up finished close-phase rows.
 try {
  await closeGraphEscalation({ journal, map, nodeId, node: { ...node, status: "closed" }, owned: () => journal.assertGeneration(nodeId, repo, generation, "close the proposal card") });
 } catch (error) {
  if (error instanceof FencedError) throw error;
  journal.recordEvent("sweep", { nodeId, repo, detail: `closed graph card sync deferred: ${String(error)}`.slice(0, 400) });
 }
 return { ...base, status: "success", detail: close.detail.slice(0, 400), close };
}

/** First non-empty line of the resolution, truncated — the receipt's one-line form. */
function gistFrom(resolution: string): string {
 const first = resolution
  .split("\n")
  .map((l) => l.trim())
  .find((l) => l.length > 0);
 const raw = first ?? "ranger research close";
 return raw.length > 140 ? `${raw.slice(0, 137)}…` : raw;
}

/**
 * How a research node's work ends (node #246): `auto` closes on its probes
 * and CI; `propose` posts a proposal comment for the principal to ratify,
 * on the same gates the walk routed it by (ruling D6/D10), re-read here
 * because run-node may be started by hand. A string is the refusal.
 */
function researchRatifyFor(
 node: NodeResult,
 rootNode: NodeResult,
 ctx: RunNodeContext,
): "auto" | "propose" | string {
 if (node.node.autonomy !== "propose") return "auto";
 const { map, config, botIdentity } = ctx;
 const id = node.ref.id;
 if (map.walk !== "full" && map.walk !== "research-only") {
  return `map ${map.repo} is walk: ${map.walk} — a propose research node needs walk: full or research-only (node #246)`;
 }
 if (parseForgeRef(map.repo).forge !== "github") {
  return `node #${id} is a propose research node on a GitLab map — ranger proposes only on GitHub maps (node #246)`;
 }
 if (node.author === botIdentity) {
  return `node #${id} was filed by ${botIdentity} — ranger never walks work it minted (node #9)`;
 }
 const principal = principalLoginForRepo(config, map.repo);
 if (principal === undefined || rootNode.author.toLowerCase() !== principal.toLowerCase()) {
  return `map root #${map.root} was authored by ${rootNode.author}, not the principal — ranger proposes only on maps the principal rooted (node #246, D6)`;
 }
 return "propose";
}

/** GitHub's comment body limit, less room for the links and the marker. */
const PROPOSAL_FINDINGS_MAX = 60_000;


/**
 * The proposal comment (node #246): the findings, which soma takes as the
 * resolution once ratified, the pushed findings branch and the CI draft,
 * what the principal does next, and the binding marker.
 */
export function proposalBody(args: {
 repo: string;
 nodeId: string;
 findings: string;
 branch: string;
 sha: string;
 draftUrl: string;
 ci: string;
}): string {
 const cut = args.findings.length > PROPOSAL_FINDINGS_MAX;
 const findings = cut ? `${args.findings.slice(0, PROPOSAL_FINDINGS_MAX)}\n\n…` : args.findings;
 return [
  findings,
  "",
  "---",
  "",
  `Findings branch: ${branchUrl(args.repo, args.branch)} (head \`${args.sha.slice(0, 12)}\`)${cut ? ", which holds the full findings" : ""}.`,
  `Research CI evidence: draft ${args.draftUrl}, ${args.ci}.`,
  "",
  `React 👍 on this comment to ratify it; ranger then closes node #${args.nodeId} citing it.`,
  "",
  proposalMarker(args.nodeId),
 ].join("\n");
}

/**
 * End a `propose` research node (node #246, rulings D8/D10): post the body
 * with `soma graph close --propose` under the machine account, and journal
 * the comment's id. The row goes to `proposed`: the claim stays, no worker
 * runs and no lane slot is held. An id soma did not name stays null; ranger
 * never guesses one. A refused post parks the node, as a refused close does.
 */
async function proposeResearch(
 ctx: RunNodeContext,
 node: NodeResult,
 args: { base: RunNodeOutcome; fence: (action: string) => void; canonical: string; body: string },
): Promise<RunNodeOutcome> {
 const { config, map, token, botIdentity, journal } = ctx;
 const repo = map.repo;
 const nodeId = args.base.nodeId;
 // run-node's write gate already refused the principal; a post is the one
 // write this lane makes on the node, so the rule is checked again here.
 assertNotPrincipal(config, botIdentity, repo);
 const bodyFile = join(tmpdir(), `ranger-propose-${fileStemFor(repo, nodeId)}.md`);
 writeFileSync(bodyFile, args.body, "utf8");
 args.fence("propose the close");
 const proposal = await graphPropose(repo, nodeId, botIdentity, token, { bodyFile }, {
  cwd: args.canonical,
  timeoutMs: GRAPH_CALL_TIMEOUT_MS,
 });
 if (!proposal.posted) {
  journal.recordEvent("refused", { nodeId, repo, detail: proposal.detail.slice(0, 400) });
  countFailure(config, journal, repo);
  stop(journal, nodeId, repo, "parked", plainPark(proposal.detail));
  return { ...args.base, status: "refused", detail: proposal.detail, proposal };
 }
 const url = proposal.commentId === null
  ? null
  : proposal.commentUrl ?? nodeCommentUrl(repo, node.url, proposal.commentId);
 const detail = proposal.commentId === null
  ? `proposal posted, but its comment id is unknown — soma printed: ${proposal.detail}`
  : `proposal comment ${proposal.commentId} ${url} — waiting for the principal's 👍`;
 args.fence("record the proposal");
 journal.updateWorker(nodeId, repo, {
  status: "proposed",
  pid: null,
  workerPgid: null,
  finishedAt: new Date().toISOString(),
  outcome: detail.slice(0, 400),
  proposalCommentId: proposal.commentId,
 });
 journal.recordEvent("proposed", { nodeId, repo, detail: detail.slice(0, 400) });
 return { ...args.base, status: "proposed", detail: detail.slice(0, 400), proposal };
}
