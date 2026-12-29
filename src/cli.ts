#!/usr/bin/env bun
import { PlacementIntentSchema, type PlacementIntent } from "./remote-test/placement-intent.ts";
import { failureOutcome } from "./operation-outcome.ts";
import { nodeRecoveryScope, recordRecovery } from "./recovery.ts";
import { recoveryPark } from "./park-reason.ts";
import { readPrivateJson } from "./remote-test/private-io.ts";
import { isGithubRepo } from "./forge-ref.ts";
import { graphReadToken, laneCredentialRefusal, lanePort } from "./forge-lanes.ts";
import { changeRequestNoun } from "./forge-text.ts";
import { mapKey, pickMap } from "./maps.ts";
import { changeDrain, type DrainTarget } from "./drain.ts";
import { configureGitHubUsage, githubUsageDirectory } from "./github-usage.ts";
import { buildUsageReport, parsePeriodStart, renderUsageReport } from "./github-usage-report.ts";
import { implementLane } from "./lanes.ts";
import { resumeNode, type ResumeNodeOptions } from "./resume.ts";
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import {
 canonicalDir,
 principalLoginForRepo,
 loadConfig,
 resolveConfigPath,
 expandHome,
 type RangerConfig,
 type RangerMapConfig,
} from "./config.ts";
import {
 graphNode,
 type FrontierEntry,
 type GraphCallOptions,
 type NodeResult,
} from "./graph.ts";
import { readFrontier } from "./frontier-cache.ts";
import { budgetPolicy } from "./budget.ts";
import { runCmd } from "./exec.ts";
import { RunMemo } from "./run-memo.ts";
import {
 renderJson,
 renderText,
 type ClaimCard,
 type MapReport,
 type ScoutReport,
} from "./report.ts";
import { classify, hitlWaiting, loadProbeRegistry } from "./route.ts";
import {
 assertReadOnlyToken,
 GateError,
 type ResolvedToken,
 type TokenIntrospection,
} from "./token-gate.ts";
import { openJournal, type Journal } from "./journal.ts";
import {
 assertCommitIdentity,
 assertWriteIdentity,
 WriteGateError,
} from "./identity.ts";
import { runNode, runNodeRunOutcome, type RunNodeContext, type RunNodeOutcome } from "./worker.ts";
import { trustCurrentGitState } from "./git-trust.ts";
import { existingWorkerLog } from "./worker-log.ts";
import { mergeGateNow, recordOperatorReview } from "./merge-desk.ts";
import { walk } from "./walk.ts";
import { emitTickRunFinished, emitNodeRunIfGenerated, type RunLedgerDeps } from "./run-ledger.ts";
import { holdAwake } from "./awake.ts";
import { enqueueJob, findJob, JobError, runJob, type RunJobContext } from "./jobs.ts";
import { BUILD_NOW_NOT_STARTED, buildNow, type BuildNowResult } from "./build-now.ts";
import { startServe } from "./serve.ts";
import { approveNode } from "./approve-node.ts";
import { stopNode } from "./stop-node.ts";
import {
 escalateMaps,
 runDigest,
 type EscalateResult,
 type DigestResult,
} from "./escalate.ts";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { summarizeShadow, writeShadowReport } from "./remote-test/shadow.ts";
import { runBaseline, validateBaselineConfig, createCommandMetrics, localCommandAdapter, sshCommandAdapter, privateOperatorPath, writePrivateBaselineReport } from "./remote-test/baseline.ts";
import { executeRemoteTest, reconcileRemoteTests, validateExecutorConfig } from "./remote-test/executor.ts";
import { ActiveRemoteTestJob, BusyRemoteTestExecutor, RevokedRemoteTestJob, openJobLedger } from "./remote-test/job-ledger.ts";
import { validateRemoteTestJob } from "./remote-test/contract.ts";
import { publishReceiptFile } from "./remote-test/artifacts.ts";
import { runSshCommand, statusSshCommand, sshOutcomeExitCode, sshOutcomeMessage, type RunSshCommand } from "./remote-test/ssh-cli.ts";
import { classifyReceiverFailure, saveRefusalDiagnostic, TaggedReceiverFailure } from "./remote-test/receiver-diagnostics.ts";
import { serveSshResponse } from "./remote-test/ssh-server.ts";
import { runCheckReporter } from "./remote-test/check-reporter.ts";
import { PR_SCAN_FAILURES, runPrHeadSubmitter } from "./remote-test/pr-head-submitter.ts";
import { BusProducerRefusal, busOutcomeExitCode, busOutcomeMessage, retryBusCommand, runBusCommand, statusBusCommand, type RunBusCommand } from "./remote-test/bus-producer.ts";
import { BusWorkerReadinessRefusal, runBusWorkerCommand } from "./remote-test/bus-worker.ts";
import { spawnBudget } from "./digest.ts";
import { runSchedulePreview } from "./planning.ts";
import { runPlanPreview } from "./plan-preview.ts";
import { runSelectionCli } from "./selection-cli.ts";

/**
 * ranger — autonomous orienteer work-graph walker.
 *
 * - `scout` (node #12) — read-only frontier/audit/HITL digest. Zero graph writes.
 * - `walk` (node #13) — the headless tick: claim + spawn + sweep. Graph writes.
 * - `run-node <id>` — the detached worker supervisor (research + implement lanes).
 * - `build-now <id>` (node #58) — the walk's claim for one chosen node, started now.
 * - `sweep` — reconcile the journal against reality.
 * - `drain` (node #165) — stop new claims on the visual lane or one headless map.
 * - `journal` — inspect the journal.
 * - `serve` (node #37) — local read-only dashboard; launches the principal's
 *   own grilling sessions, never a graph write.
 */

const READONLY_SURFACE = ["audit", "frontier", "node"] as const;

interface ScoutOptions {
 config: string | undefined;
 json: boolean;
}

export interface ScoutDeps {
 journal: Journal;
 now?: () => Date;
 gate?: (config: RangerConfig, repo: string) => Promise<{ token: ResolvedToken; info: TokenIntrospection }>;
 soma?: GraphCallOptions["runner"];
 gh?: typeof runCmd;
 memo?: RunMemo;
}

type ScoutMap = RangerConfig["maps"][number];
type GatedMap = { token: ResolvedToken; info: TokenIntrospection } | { error: string };

async function gateMap(config: RangerConfig, map: ScoutMap, deps: ScoutDeps): Promise<GatedMap> {
 try {
  return await (deps.gate ?? assertReadOnlyToken)(config, map.repo);
 } catch (error) {
  return { error: error instanceof GateError ? error.message : String(error) };
 }
}

async function scoutOneMap(
 config: RangerConfig,
 map: ScoutMap,
 registry: ReturnType<typeof loadProbeRegistry>,
 gated: GatedMap,
 deps: ScoutDeps & { memo: RunMemo },
): Promise<MapReport> {
 const base: MapReport = {
  repo: map.repo,
  root: map.root,
  walk: map.walk,
  ok: true,
  frontier: [],
  hitlWaiting: [],
  claims: [],
  receiptLessCloses: [],
  openWithoutCheckpoint: [],
  auditNodes: 0,
 };
 if ("error" in gated) return { ...base, ok: false, error: gated.error };
 const { token } = gated;
 const soma = deps.soma === undefined ? {} : { runner: deps.soma };

 try {
  const read = await readFrontier({
   journal: deps.journal,
   repo: map.repo,
   root: map.root,
   token,
   policy: budgetPolicy(config),
   maxAgeMs: config.budget.frontierMaxAgeMin * 60_000,
   now: (deps.now ?? (() => new Date()))(),
   audit: "refresh",
   findings: "required",
   memo: deps.memo,
   ...soma,
   ...(deps.gh === undefined ? {} : { gh: deps.gh }),
  });
  const audit = read.findings;
  if (audit === undefined) {
   throw new Error(read.auditNote ?? (read.briefs.ok ? "soma graph audit not read yet" : read.briefs.error));
  }

  const classified = read.frontier.frontier.map((entry: FrontierEntry) =>
   classify(entry, map.repo, map.walk, registry, {
        botIdentity: config.bot.identity,
        principal: principalLoginForRepo(config, map.repo),
        allowlist: map.nodes,
        skip: map.skip,
      }),
  );
  const waiting = hitlWaiting(classified);

  const claims: ClaimCard[] = [];
  for (const claimed of audit.openClaimed) {
   const node: NodeResult = await graphNode(map.repo, claimed.id, token, soma);
   claims.push({
    id: claimed.id,
    title: node.node.title,
    assignees: claimed.assignees,
    worker: "unknown",
   });
  }

  return {
   ...base,
   frontier: classified,
   hitlWaiting: waiting,
   claims,
   receiptLessCloses: audit.closedWithoutReceipt,
   openWithoutCheckpoint: audit.openWithoutCheckpoint,
   auditNodes: audit.nodes,
  };
 } catch (error) {
  return {
   ...base,
   ok: false,
   error: error instanceof Error ? error.message : String(error),
  };
 }
}

export async function scoutMaps(config: RangerConfig, deps: ScoutDeps): Promise<ScoutReport> {
 const registry = loadProbeRegistry();
 const run = { ...deps, memo: deps.memo ?? new RunMemo() };
 const gated: GatedMap[] = [];
 for (const map of config.maps) gated.push(await gateMap(config, map, run));

 const info = gated.flatMap((g, i) => "info" in g && g.info.forge === "github" && isGithubRepo(config.maps[i].repo) ? [g.info] : []).at(0);
 const identity = { login: info?.login ?? "", tokenType: info?.tokenType ?? "fine-grained" };

 const maps: MapReport[] = [];
 for (const [i, map] of config.maps.entries()) {
  maps.push(await scoutOneMap(config, map, registry, gated[i], run));
 }

 return {
  generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
  identity,
  readonlySurface: [...READONLY_SURFACE],
  maps,
 };
}

async function runScout(opts: ScoutOptions): Promise<ScoutReport> {
 const configPath = resolveConfigPath(opts.config, process.env, process.cwd());
 const { config } = loadConfig(configPath);
 const journal = openJournal(config);
 try {
  return await scoutMaps(config, { journal });
 } finally {
  journal.close();
 }
}

function loadCtx(configPath: string): {
 config: RangerConfig;
 journal: Journal;
} {
 const { config } = loadConfig(configPath);
 const journal = openJournal(config);
 return { config, journal };
}

export interface TickDeps {
 loadCtx?: typeof loadCtx;
 escalateMaps?: typeof escalateMaps;
 walk?: typeof walk;
 now?: () => Date;
 ledger?: RunLedgerDeps;
}

/** The tick action without process I/O or exit, including its ledger attempt. */
export async function runTick(
 configPath: string,
 deps: TickDeps = {},
): Promise<{ exitCode: number; report: string }> {
 let config: RangerConfig;
 let journal: Journal;
 const failure = (error: unknown) => ({
  exitCode: 1,
  report: `ranger tick: ${error instanceof Error ? error.message : String(error)}\n`,
 });
 try {
  ({ config, journal } = (deps.loadCtx ?? loadCtx)(configPath));
 } catch (error) {
  return failure(error);
 }
 const now = deps.now ?? (() => new Date());
 const startedAt = now().toISOString();
 let result: { exitCode: number; report: string };
 let escalateResult: EscalateResult | null = null;
 const memo = new RunMemo();
 try {
  let escalateError: string | undefined;
  try {
   escalateResult = await (deps.escalateMaps ?? escalateMaps)(config, journal, { memo });
  } catch (error) {
   escalateError = error instanceof Error ? error.message : String(error);
  }
  const walkResult = await (deps.walk ?? walk)({ config, configPath, journal, memo });
  const failed =
   escalateError !== undefined ||
   (escalateResult?.maps.some((m) => !m.ok) ?? false) ||
   walkResult.maps.some((m) => m.errors.length > 0) ||
   (walkResult.jobs?.errors.length ?? 0) > 0 ||
   walkResult.intake.error !== undefined ||
   walkResult.intake.threads.some((t) => t.error !== undefined || (t.gate?.errors.length ?? 0) > 0);
  result = {
   exitCode: failed ? 2 : 0,
   report: JSON.stringify({
    generatedAt: now().toISOString(),
    escalate: escalateResult ?? { error: escalateError, maps: [] },
    walk: walkResult,
   }, null, 2) + "\n",
  };
 } catch (error) {
  result = failure(error);
 }
 try {
  await emitTickRunFinished(config, journal, {
   startedAt, endedAt: now().toISOString(), exitCode: result.exitCode, escalation: escalateResult,
  }, deps.ledger);
 } finally {
  journal.close();
 }
 return result;
}

/** Resolve the write credential + bot identity for a map, gating the principal, and the credential its graph reads run under. */
async function writeContext(config: RangerConfig, map: RangerMapConfig) {
 const refusal = laneCredentialRefusal(config, map.repo);
 if (refusal !== null) throw new WriteGateError(refusal);
 const identity = await assertWriteIdentity(config, map.repo);
 return { ...identity, graphToken: await graphReadToken(config, map.repo, identity.token) };
}

/** `writeContext` for a run-node, plus a GitLab map's commit identity (node #127). */
async function runNodeContext(config: RangerConfig, map: RangerMapConfig) {
 const refusal = laneCredentialRefusal(config, map.repo);
 if (refusal !== null) throw new WriteGateError(refusal);
 return assertCommitIdentity(config, map.repo);
}

async function runWalk(configPath: string): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 const result = await walk({ config, configPath, journal });
 return renderWalkJson(result);
}

export interface RunRunNodeDeps {
 loadCtx?: typeof loadCtx;
 runNodeContext?: typeof runNodeContext;
 runNode?: typeof runNode;
 worker?: Partial<Omit<RunNodeContext, "config" | "map" | "token" | "botIdentity" | "commitAuthor" | "journal">>;
 now?: () => Date;
 ledger?: RunLedgerDeps;
}

export async function runRunNode(
 nodeId: string,
 repo: string | undefined,
 configPath: string,
 deps: RunRunNodeDeps = {},
 reservationGeneration?: number,
): Promise<string> {
 const now = deps.now ?? (() => new Date());
 const startedAt = now().toISOString();
 const { config, journal } = (deps.loadCtx ?? loadCtx)(configPath);
 try {
  const map = pickMap(config, repo);
  let identity: Awaited<ReturnType<typeof runNodeContext>>;
  try { identity = await (deps.runNodeContext ?? runNodeContext)(config, map); }
  catch (error) {
   if (reservationGeneration === undefined) throw error;
   const scoped = journal.forWorker(nodeId, map.repo, reservationGeneration);
   const state = recordRecovery(scoped, nodeRecoveryScope(map.repo, nodeId), failureOutcome(error), { now: now() });
   const park = recoveryPark(state);
   const reason = park.sentence;
   scoped.updateWorker(nodeId, map.repo, { status: "parked", pid: null, workerPgid: null, park });
   scoped.recordEvent("parked", { nodeId, repo: map.repo, detail: reason });
   return JSON.stringify({ status: "parked", reason }, null, 2);
  }
  const { token, botIdentity, commitAuthor } = identity;
  let generation: number | undefined;
  let outcome: RunNodeOutcome | undefined;
  let mapRoot: { id: string; serves?: unknown } | undefined;
  try {
   outcome = await (deps.runNode ?? runNode)(nodeId, {
    ...deps.worker,
    generation: reservationGeneration,
    config, map, token, botIdentity, commitAuthor, journal,
    onMapRootRead: root => { mapRoot = { id: String(map.root), serves: root.node.serves }; },
    onGenerationBegun: begun => { generation = begun; },
   });
   return JSON.stringify(outcome, null, 2);
  } finally {
   await emitNodeRunIfGenerated(config, journal, {
    repo: map.repo, nodeId, generation, startedAt, mapRoot,
    outcome: outcome === undefined ? "failed" : runNodeRunOutcome(outcome.status),
   }, now, deps.ledger);
  }
 } finally {
  journal.close();
 }
}

async function runSweep(configPath: string): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 try {
  const result = await walk({ config, configPath, journal, maintenance: "sweep" });
  return JSON.stringify(result.maps.map(m => ({ repo: m.repo, walk: m.walkMode, swept: m.sweep !== undefined,
   ...(m.sweep === undefined ? { reason: m.gateReason } : { result: m.sweep }), errors: m.errors })), null, 2);
 } finally { journal.close(); }
}

/** How long `merge-desk --settle` waits for GitHub to compute mergeability, and how often it asks. */
const SETTLE_MAX_MS = 90_000;
const SETTLE_POLL_MS = 10_000;

/**
 * A merge moves the base under every other PR on the map, and GitHub
 * recomputes their mergeability lazily: a desk pass right after the merge
 * reads null ("still computing") and leaves a PR that now conflicts for the
 * next tick. Wait until every awaiting-merge PR on the map has a computed
 * answer (bounded), so the pass that follows sends a conflict back for its
 * base merge now.
 */
async function settleMergeability(config: RangerConfig, journal: Journal, map: RangerMapConfig, token: string): Promise<void> {
 const port = lanePort(config, map.repo);
 const prs = journal
  .listWorkers(map.repo, map.root)
  .filter((w) => w.status === "awaiting-merge" && w.prNumber !== null)
  .map((w) => w.prNumber as number);
 const deadline = Date.now() + SETTLE_MAX_MS;
 let waiting = prs;
 while (waiting.length > 0 && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
  const still: number[] = [];
  for (const n of waiting) {
   try {
    const pr = await port.getPr(map.repo, n, token);
    if (pr.state === "open" && pr.mergeState === "pending") still.push(n);
   } catch {
    still.push(n);
   }
  }
  waiting = still;
 }
}

interface NodeChangeRequest {
 config: RangerConfig;
 journal: Journal;
 map: RangerMapConfig;
 prNumber: number;
 token: string;
 botIdentity: string;
}

async function withNodeChangeRequest(
 nodeId: string,
 selector: string,
 configPath: string,
 act: (cr: NodeChangeRequest) => Promise<{ ok: boolean; text: string }>,
): Promise<{ ok: boolean; text: string }> {
 const { config, journal } = loadCtx(configPath);
 try {
  const map = pickMap(config, selector);
  const row = journal.getWorker(nodeId, map.repo);
  if (row?.root !== map.root || row.prNumber === null) {
   return { ok: false, text: `node ${nodeId} has no ${changeRequestNoun(map.repo)} recorded on ${mapKey(map)}` };
  }
  const { token, botIdentity } = await writeContext(config, map);
  return await act({ config, journal, map, prNumber: row.prNumber, token, botIdentity });
 } finally {
  journal.close();
 }
}

function runRecordReview(nodeId: string, selector: string, sageOutput: string, configPath: string): Promise<{ ok: boolean; text: string }> {
 return withNodeChangeRequest(nodeId, selector, configPath, async ({ config, journal, map, prNumber, token, botIdentity }) => {
  const outcome = await recordOperatorReview({ github: lanePort(config, map.repo), journal, map, nodeId, prNumber, sageOutput, token, botIdentity });
  if ("refused" in outcome) return { ok: false, text: `not recorded: ${outcome.refused}` };
  const r = outcome.recorded;
  return { ok: true, text: `recorded round ${r.round} at ${r.sha.slice(0, 8)}: ${r.blockers} blocker(s), ${r.majors} major(s); \`ranger merge-gate ${nodeId} --map ${mapKey(map)} --sha ${r.sha}\` reads it` };
 });
}

/**
 * Operator verb: the merge desk's gate for one node's PR, read live. Exits 0
 * only when the gate passes at exactly `sha`; otherwise it names the check
 * on stderr and exits 2. Reads only. `ranger serve` runs it before a
 * dashboard merge of an awaiting-merge row.
 */
function runMergeGate(nodeId: string, selector: string, sha: string, configPath: string): Promise<{ ok: boolean; text: string }> {
 return withNodeChangeRequest(nodeId, selector, configPath, async ({ config, map, prNumber, token, botIdentity }) => {
  const gate = await mergeGateNow(lanePort(config, map.repo), map, prNumber, token, botIdentity);
  if (gate.status !== "pass") return { ok: false, text: `merge gate ${gate.status} (${gate.check}): ${gate.reason}` };
  if (gate.headSha !== sha) {
   return { ok: false, text: `the gate passes at ${gate.headSha.slice(0, 8)}, not at the confirmed head ${sha.slice(0, 8)}` };
  }
  return { ok: true, text: JSON.stringify({ nodeId, pr: prNumber, gate }, null, 2) };
 });
}

/**
 * Operator verb: one map's merge desk, now — the tick's desk phase for that
 * map alone. `ranger serve` runs it after a dashboard merge, so the merged
 * node starts its close without waiting for the next tick. Like the tick it
 * spawns the close (and any send-back) as a detached run-node.
 */
async function runMergeDeskNow(selector: string, configPath: string, settle = false): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 try {
  const map = pickMap(config, selector);
  const { token } = await writeContext(config, map);
  if (settle) await settleMergeability(config, journal, map, token);
  const result = await walk({ config, configPath, journal, maintenance: { desk: mapKey(map) } });
  return JSON.stringify(result.maps.find(m => m.repo === map.repo && m.sweep?.repo === map.repo)?.sweep?.mergeDesk ?? { idle: "no row on this map waits on a merge" }, null, 2);
 } finally {
  journal.close();
 }
}

/**
 * Operator verb (design §5/§7): put a parked, failed or stuck node back in
 * motion. The row returns to `claimed` and a detached run-node takes it as a
 * new occupant; the implement lane re-derives its phase from GitHub (F2), so
 * a resumed node picks up where its PR is. The tracker claim is untouched —
 * a node whose claim was released must be re-claimed by the walk instead.
 */
async function runResumeNode(
 nodeId: string,
 repo: string | undefined,
 configPath: string,
 options: ResumeNodeOptions,
): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 try {
  return JSON.stringify(await resumeNode(nodeId, repo, { config, configPath, journal }, options), null, 2);
 } finally {
  journal.close();
 }
}

/**
 * Operator verb (node #58): claim one walkable frontier node and start it
 * now, through the walk's own classification and claim (src/build-now.ts).
 */
function parsePlacement(value: string, prior?: PlacementIntent): PlacementIntent {
 if (prior !== undefined || value.length > 4096) throw new Error("Invalid placement");
 try {
  const choice: unknown = JSON.parse(value);
  if (JSON.stringify(choice) !== value.replace(/[ \r\n\t]/g, "")) throw new Error("Ambiguous placement");
  return PlacementIntentSchema.parse(choice);
 } catch (error) {
  throw new Error("Invalid placement", { cause: error });
 }
}

async function runBuildNow(
 nodeId: string,
 selector: string,
 configPath: string,
 force?: boolean,
 placement?: PlacementIntent,
): Promise<{ result: BuildNowResult; out: string }> {
 const { config, journal } = loadCtx(configPath);
 try {
  const map = pickMap(config, selector);
  if (map.walk === "none") throw new Error(`${mapKey(map)} is walk: none — registered, not walked`);
  const { token, botIdentity, graphToken } = await writeContext(config, map);
  const result = await buildNow(nodeId, { config, configPath, journal, map, token, botIdentity, graphToken, force, placement });
  return { result, out: JSON.stringify(result, null, 2) };
 } finally {
  journal.close();
 }
}

/**
 * Operator verb (node #81): list what changed in the canonical checkout's git
 * state since ranger last saw it clean, with the state's hash; with that
 * hash, adopt exactly that state as known-good. Run-nodes park on any other
 * change.
 */
async function runTrustGit(selector: string, configPath: string, hash?: string): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 try {
  const map = pickMap(config, selector);
  const canonical = canonicalDir(config, map);
  const result = await trustCurrentGitState(journal, canonical, map.repo, hash);
  const next = result.recorded
   ? {}
   : { next: `vet every change listed, then: ranger trust-git --map ${mapKey(map)} --hash ${result.hash}` };
  return JSON.stringify({ map: mapKey(map), canonical, ...result, ...next }, null, 2);
 } finally {
  journal.close();
 }
}

/** Operator verb (design §7): clear the dead-man pause and its counter. */
function runResumeRun(configPath: string): string {
 const { journal } = loadCtx(configPath);
 const was = { paused: journal.isPaused(), deadmanCount: journal.deadmanCount() };
 journal.setPaused(false);
 journal.resetDeadman();
 journal.recordEvent("sweep", { detail: `resume-run by operator (was paused=${was.paused}, dead-man ${was.deadmanCount})` });
 journal.close();
 return JSON.stringify({ resumed: true, was }, null, 2);
}

async function runDrain(
 configPath: string,
 opts: { lane?: string; map?: string; off?: boolean },
): Promise<string> {
 if ((opts.lane === undefined) === (opts.map === undefined)) {
  throw new Error("name exactly one of --lane visual or --map <owner/name#root>");
 }
 const drained = opts.off !== true;
 const { config } = loadConfig(configPath);
 let target: DrainTarget;
 if (opts.lane !== undefined) {
  if (opts.lane !== "visual") {
   throw new Error(`--lane '${opts.lane}' cannot be drained: only the visual lane is a machine-wide switch; drain a headless map with --map <owner/name#root>`);
  }
  target = { scope: "lane", lane: "visual" };
 } else {
  const map = pickMap(config, opts.map);
  if (implementLane(map) === "visual") {
   throw new Error(`${mapKey(map)} is on the visual lane, which drains as one switch for every visual map: \`ranger drain --lane visual${drained ? "" : " --off"}\``);
  }
  target = { scope: "map", key: mapKey(map) };
 }
 const journal = openJournal(config);
 try {
  return JSON.stringify(await changeDrain(journal, target, drained), null, 2);
 } finally {
  journal.close();
 }
}

/**
 * The journal as JSON. `nodeId` keeps one node's rows only (ranger issue
 * #229), and names each of its workers' log file: the session the
 * principal opens on a parked node reads its reason there.
 */
async function runJournal(
 repo: string | undefined,
 configPath: string,
 nodeId?: string,
): Promise<string> {
 const { config, journal } = loadCtx(configPath);
 const target = repo === undefined ? undefined : normalizeRepo(repo, config);
 const journalPath = expandHome(config.state.journalPath);
 const ofNode = <T extends { nodeId: string | null }>(rows: T[]): T[] =>
  nodeId === undefined ? rows : rows.filter((r) => r.nodeId === nodeId);
 const workers = ofNode(journal.listWorkers(target));
 const rows = {
  journalPath,
  paused: journal.isPaused(),
  deadmanCount: journal.deadmanCount(),
  spawnsToday: journal.spawnsToday(),
  workers:
   nodeId === undefined
    ? workers
    : workers.map((w) => ({ ...w, workerLog: existingWorkerLog(journalPath, w.repo, w.nodeId, w.generation) })),
  escalations: ofNode(journal.listEscalations(target)),
  events: journal.listEvents(target, 50, nodeId),
 };
 journal.close();
 return JSON.stringify(rows, null, 2);
}

function normalizeRepo(repo: string, config: RangerConfig): string {
 const map = config.maps.find(
  (m) => m.repo === repo || m.repo.endsWith(`/${repo}`),
 );
 return map?.repo ?? repo;
}

function renderWalkJson(result: unknown): string {
 return JSON.stringify(result, null, 2);
}

function renderEscalateText(result: EscalateResult | DigestResult): string {
 const lines: string[] = [`ranger escalate — ${result.generatedAt}`];
 for (const map of result.maps) {
  if (!map.ok) {
   lines.push(`map: ${map.repo}`, `  ✗ FAILED — ${map.error}`, "");
   continue;
  }
  if (map.kind === "digest") {
   const d = map;
   lines.push(`map: ${map.repo} (digest ${d.action} ${d.digestMessageId})`);
   lines.push(
    `  cards: ${d.cards.length}${d.cards.length ? ` (${d.cards.map((c) => `#${c.nodeId} ${c.ageDays}d`).join(", ")})` : " — clean"}`,
   );
   lines.push(
    `  audit: receipt-less ${d.receiptLessCloses.length}${d.receiptLessCloses.length ? ` ${d.receiptLessCloses.join(",")}` : ""} · stale ${d.openClaims.length} · budget ${spawnBudget(d.budget.spawnsToday, d.budget.spawnCapPerDay)}${d.budget.paused ? " PAUSED" : ""}`,
   );
  } else {
   const e = map;
   lines.push(`map: ${map.repo}`);
   lines.push(
    `  posted: ${e.posted.length ? e.posted.map((n) => `#${n}`).join(", ") : "—"}`,
   );
   lines.push(
    `  edited: ${e.edited.length ? e.edited.map((n) => `#${n}`).join(", ") : "—"}`,
   );
   lines.push(
    `  keptOpen: ${e.keptOpen.length ? e.keptOpen.map((n) => `#${n}`).join(", ") : "—"}`,
   );
   lines.push(`  cards: ${e.cards.length}`);
   if (e.cardErrors.length > 0) {
    lines.push(`  ⚠ retry-next-tick: ${e.cardErrors.join("; ")}`);
   }
  }
  lines.push("");
 }
 return lines.join("\n").trimEnd();
}

const quietNotice = (_line: string): void => undefined;

function recordGitHubUsageFor(action: Command): void {
 const { config: configOption } = action.opts<{ config?: string }>();
 try {
  const { config } = loadConfig(resolveConfigPath(configOption, process.env, process.cwd()), process.env, quietNotice);
  configureGitHubUsage({ directory: githubUsageDirectory(expandHome(config.state.journalPath)), command: action.name() });
 } catch {
  configureGitHubUsage(null);
 }
}

const program = new Command();
program
 .name("ranger")
 .description("Autonomous orienteer work-graph walker")
 .version(pkg.version);

const planPreview = program.command("preview-plan")
 .description("Preview a project allocation from JSON on stdin without reading local settings or scheduling work")
 .action(runPlanPreview);

const schedulePreview = program.command("preview-schedule")
 .description("Rank synthetic fresh claims from JSON on stdin without dispatch or local settings")
 .action(runSchedulePreview);

program.hook("preAction", (_root, action) => {
 if (action !== planPreview && action !== schedulePreview) recordGitHubUsageFor(action);
});

program.command("select-substrate")
 .description("Select a parser substrate from a versioned JSON request on stdin; quota refresh only, no task dispatch")
 .option("-c, --config <path>", "path to ranger.yaml")
 .action(async (options: { config?: string }) => runSelectionCli(options.config));

const remoteTest = program.command("remote-test")
 .description("Operator-only remote-test tooling; local verification remains the default");

remoteTest.command("run")
 .description("Stage a clean HEAD, save its exact job, then submit once over verified SSH")
 .requiredOption("--config <path>", "private reviewed SSH endpoint/profile JSON")
 .requiredOption("--request <path>", "private V1 request excluding commit/tree/bundle digests")
 .requiredOption("--worktree <path>", "clean committed source worktree")
 .requiredOption("--staging-root <path>", "existing private source staging root outside git")
 .requiredOption("--job-output <path>", "new private exact job JSON for receipt lookup")
 .requiredOption("--output <path>", "new private terminal receipt JSON")
 .action(async (options: RunSshCommand) => {
  const abort = new AbortController(), cancel = () => abort.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { const result = await runSshCommand(options, { signal: abort.signal }); process.stdout.write(sshOutcomeMessage(result)); process.exitCode = sshOutcomeExitCode(result); }
  catch { process.stderr.write("ranger remote-test run: private input, staging or publication failed. If an exact job was saved, query status before any retry.\n"); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("status")
 .description("Retrieve only the saved exact job's terminal receipt; never resubmit")
 .requiredOption("--config <path>", "private reviewed SSH endpoint/profile JSON")
 .requiredOption("--job <path>", "saved exact V1 job JSON")
 .requiredOption("--output <path>", "new private terminal receipt JSON")
 .action(async (options: { config: string; job: string; output: string }) => {
  const abort = new AbortController(), cancel = () => abort.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { const result = await statusSshCommand(options, { signal: abort.signal }); process.stdout.write(sshOutcomeMessage(result)); process.exitCode = sshOutcomeExitCode(result); }
  catch { process.stderr.write("ranger remote-test status: private input or receipt publication failed.\n"); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

function busFailure(command: string, error: unknown) {
 const detail = error instanceof BusProducerRefusal ? `${error.stage} refusal: ${error.message}` : "private input, staging or publication failed";
 process.stderr.write(`ranger remote-test ${command}: ${detail}. If a bus request was saved, bus-status or bus-retry use it; nothing ran locally.\n`);
 process.exitCode = 1;
}

remoteTest.command("submit-pr-heads")
 .description("Opt-in scan of registered repositories for exact same-repository PR heads; durable submission only")
 .option("-c, --config <path>", "Ranger operator configuration")
 .action(async (options: { config?: string }) => {
  try {
   const { config } = loadConfig(resolveConfigPath(options.config, process.env, process.cwd()));
   const events = await runPrHeadSubmitter(config);
   process.stdout.write(`PR-head scan: ${events.filter(event => event.code === "submitted").length} submitted, ${events.length} outcomes.\n`);
   if (events.some(event => PR_SCAN_FAILURES.has(event.code))) process.exitCode = 1;
  } catch { process.stderr.write("ranger remote-test submit-pr-heads: private configuration or scan failed; inspect private state before recovery.\n"); process.exitCode = 1; }
 });

remoteTest.command("bus-run")
 .description("Opt-in: stage a clean HEAD over SSH, save the exact signed-bus request, then publish it once (submission only, never a test result)")
 .requiredOption("--config <path>", "private bus configuration JSON")
 .requiredOption("--signer <path>", "private issuer key JSON")
 .requiredOption("--request <path>", "private V1 request excluding commit/tree/bundle digests")
 .requiredOption("--worktree <path>", "clean committed source worktree")
 .requiredOption("--staging-root <path>", "existing private source staging root outside git")
 .requiredOption("--request-output <path>", "new private saved bus request for status and retry")
 .action(async (options: RunBusCommand) => {
  const abort = new AbortController(), cancel = () => { abort.abort(); };
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { const result = await runBusCommand(options, { ssh: { signal: abort.signal } }); process.stdout.write(busOutcomeMessage(result)); process.exitCode = busOutcomeExitCode(result); }
  catch (error) { busFailure("bus-run", error); }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("bus-retry")
 .description("Explicitly republish one saved bus request with its original message ID; never restages or refreshes it")
 .requiredOption("--config <path>", "private bus configuration JSON")
 .requiredOption("--signer <path>", "private issuer key JSON")
 .requiredOption("--request <path>", "saved bus request from bus-run")
 .action(async (options: { config: string; signer: string; request: string }) => {
  try { const result = await retryBusCommand(options); process.stdout.write(busOutcomeMessage(result)); process.exitCode = busOutcomeExitCode(result); }
  catch (error) { busFailure("bus-retry", error); }
 });

remoteTest.command("bus-status")
 .description("Retrieve only the saved bus request's terminal receipt over SSH; never stages, publishes or resubmits")
 .requiredOption("--config <path>", "private bus configuration JSON")
 .requiredOption("--request <path>", "saved bus request from bus-run")
 .requiredOption("--output <path>", "new private terminal receipt JSON")
 .action(async (options: { config: string; request: string; output: string }) => {
  const abort = new AbortController(), cancel = () => { abort.abort(); };
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { const result = await statusBusCommand(options, { ssh: { signal: abort.signal } }); process.stdout.write(sshOutcomeMessage(result)); process.exitCode = sshOutcomeExitCode(result); }
  catch (error) { busFailure("bus-status", error); }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("bus-worker")
 .description("Opt-in one-job durable bus worker; recovery and local verification authority remain explicit")
 .requiredOption("--config <path>", "private bus configuration JSON")
 .requiredOption("--executor-config <path>", "private reviewed executor configuration JSON")
 .requiredOption("--signer <path>", "private result signer JSON")
 .requiredOption("--outbox-root <path>", "private terminal outbox directory outside the jobs root")
 .action(async (options: { config: string; executorConfig: string; signer: string; outboxRoot: string }) => {
  const abort = new AbortController(), cancel = () => { abort.abort(); };
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { await runBusWorkerCommand(options, abort.signal); }
  catch (error) { process.stderr.write(`ranger remote-test bus-worker: not ready (${error instanceof BusWorkerReadinessRefusal ? error.code : "private_configuration"})\n`); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("worker-status")
 .description("Look up an exact saved worker request and report its verified receipt without applying changes")
 .requiredOption("--config <path>", "private worker SSH target JSON")
 .requiredOption("--state-root <path>", "private directory containing the saved request")
 .requiredOption("--job <uuid>", "saved worker job ID")
 .action(async (options: { config: string; stateRoot: string; job: string }) => {
  const abort = new AbortController(), cancel = () => { abort.abort(); };
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
   const { workerStatus } = await import("./remote-test/worker-status.ts");
   const receipt = await workerStatus(options, abort.signal);
   if ("refused" in receipt) {
    process.stderr.write(`Worker request refused before launch${receipt.reason ? " (" + receipt.reason + ")" : ""}.\n`);
    process.exitCode = 1;
    return;
   }
   process.stdout.write(JSON.stringify(receipt) + "\n");
   if (receipt.code !== 0) process.exitCode = 1;
  } catch (error) {
   process.stderr.write(error instanceof Error ? "Worker status unavailable. Inspect private state before retrying.\n" : "Unknown worker status failure.\n");
   process.exitCode = 1;
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("worker-stdio")
 .description("Receive one bounded worker request or look up its result on stdin")
 .requiredOption("--config <path>", "private worker receiver JSON configuration")
 .action(async (options: { config: string }) => {
  try {
   const { workerStdio } = await import("./remote-test/worker-receiver.ts");
   await workerStdio(options.config);
  } catch (error) {
   process.stderr.write(error instanceof Error ? "Worker request refused or incomplete.\n" : "Unknown worker receiver failure.\n");
   process.exitCode = 1;
  }
 });

remoteTest.command("serve-stdio")
 .description("Fixed operator-only SSH entry point: receive one structured request on stdin")
 .requiredOption("--config <path>", "reviewed private executor JSON configuration")
 .option("--diagnostics-root <absolute-directory>", "existing private operator-only refusal store (default off)")
 .action(async (options: { config: string; diagnosticsRoot?: string }) => {
  const diagnostics = options.diagnosticsRoot === undefined ? undefined : { root: options.diagnosticsRoot };
  const stdin = Bun.stdin.stream().getReader();
  let interrupted: TaggedReceiverFailure | undefined;
  const input = (async function* () { for (;;) { const { done, value } = await stdin.read(); if (interrupted) throw interrupted; if (done) return; yield value; } })();
  const abort = new AbortController(), cancel = () => { abort.abort(); interrupted = new TaggedReceiverFailure("interrupted", "SSH input interrupted"); stdin.cancel(interrupted).catch(() => undefined); };
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel); process.once("SIGHUP", cancel);
  // Includes upload idle time and bounded executor cleanup. No silent daemon.
  const timer = setTimeout(cancel, 15 * 60_000);
  try {
   let config;
   try {
    const text = await readFile(await privateOperatorPath(options.config, true), "utf8");
    try { config = JSON.parse(text); }
    catch { throw new TaggedReceiverFailure("invalid_config", "Invalid private executor config"); }
   }
   catch (error) {
    const failure = classifyReceiverFailure(error, "config");
    await saveRefusalDiagnostic(diagnostics, { operation: null, job: null, primary: failure });
    throw Error("Invalid private executor config");
   }
   const response = await serveSshResponse(input, config, { signal: abort.signal, diagnostics });
   process.stdout.write(JSON.stringify(response) + "\n");
  } catch { process.stderr.write("ranger remote-test serve-stdio: request, admission, execution or storage failed; inspect private operator state.\n"); process.exitCode = 1; }
  finally { clearTimeout(timer); process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); process.removeListener("SIGHUP", cancel); }
 });

remoteTest.command("execute")
 .description("Execute one admitted immutable job using an operator-owned profile and rootless Podman")
 .requiredOption("--config <path>", "reviewed private executor JSON configuration")
 .requiredOption("--job <path>", "admitted V1 job identity JSON")
 .requiredOption("--bundle <path>", "staged immutable Git bundle")
 .requiredOption("--output <path>", "new private terminal receipt JSON")
 .action(async (options: { config: string; job: string; bundle: string; output: string }) => {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  let receiptStored = false;
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
   const config = validateExecutorConfig(JSON.parse(await readFile(await privateOperatorPath(options.config, true), "utf8")));
   const job = JSON.parse(await readFile(options.job, "utf8"));
   // Reject tracked operator state and reserve the receipt before any execution.
   await privateOperatorPath(`${config.jobsRoot}/receipt-check`);
   const destination = await privateOperatorPath(options.output);
   const reservation = `${destination}.reservation`;
   await mkdir(reservation, { mode: 0o700 });
   try {
    try { await lstat(destination); throw Error("Receipt output already exists"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    const receipt = await executeRemoteTest({ config, job, bundlePath: options.bundle }, { signal: abort.signal });
    receiptStored = true;
    await publishReceiptFile(destination, receipt);
    process.stdout.write(`Remote-test ${receipt.status}; private receipt saved.\n`);
    process.exitCode = receipt.status === "passed" ? 0 : 1;
   } finally { await rm(reservation, { recursive: true }); }
  } catch (error) {
   if (error instanceof ActiveRemoteTestJob) {
    process.stderr.write(`Remote-test active (attempt ${error.status.attempt}); query status.\n`); process.exitCode = 1; return;
   }
   if (error instanceof RevokedRemoteTestJob) {
    process.stderr.write("Remote-test observed passed outcome is revoked; no accepted success.\n"); process.exitCode = 1; return;
   }
   if (error instanceof BusyRemoteTestExecutor) {
    process.stderr.write("Remote-test executor busy; this job was not admitted. Inspect the active attempt or recover with the executor stopped.\n"); process.exitCode = 1; return;
   }
   process.stderr.write(receiptStored
    ? "ranger remote-test execute: durable receipt stored; output export failed. Repeat execute with the identical job and a new output path, or query status; do not export loose artifacts.\n"
    : "ranger remote-test execute: configuration, admission, execution or receipt storage failed; inspect private state and recover interrupted attempts with the executor stopped.\n");
   process.exitCode = 1;
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
 });

remoteTest.command("recover")
 .description("Reconcile interrupted jobs; requires the former executor to be stopped")
 .requiredOption("--config <path>", "reviewed private executor JSON configuration")
 .requiredOption("--executor-stopped", "operator confirms the former executor is stopped")
 .action(async (options: { config: string }) => {
  try {
   const config = JSON.parse(await readFile(await privateOperatorPath(options.config, true), "utf8"));
   await reconcileRemoteTests(config);
   process.stdout.write("Remote-test recovery complete; interrupted jobs have at most one infrastructure retry.\n");
  } catch { process.stderr.write("Remote-test recovery failed; admission remains fenced. Inspect private executor state.\n"); process.exitCode = 1; }
 });

remoteTest.command("cancel")
 .description("Durably cancel an exact remote-test job generation")
 .requiredOption("--config <path>", "reviewed private executor JSON configuration")
 .requiredOption("--job <path>", "V1 job identity JSON")
 .action(async (options: { config: string; job: string }) => {
  try {
   const config = validateExecutorConfig(JSON.parse(await readFile(await privateOperatorPath(options.config, true), "utf8")));
   const job = JSON.parse(await readFile(options.job, "utf8"));
   const selected = config.profiles.find(p => p.profile.profileId === job?.profileId);
   if (!selected) throw Error("Unapproved cancellation profile");
   const validated = validateRemoteTestJob(job, selected.profile);
   const ledger = await openJobLedger(config.jobsRoot, config.executorId);
   try { ledger.cancel(validated); } finally { ledger.close(); }
   process.stdout.write("Remote-test generation cancellation recorded.\n");
  } catch { process.stderr.write("Remote-test cancellation failed; inspect private executor state.\n"); process.exitCode = 1; }
 });

remoteTest.command("shadow-summary")
 .description("Summarize up to ten private measured pilot jobs; missing/fixture metrics remain pending")
 .requiredOption("--input <path>", "private V1 pilot measurements JSON outside git")
 .requiredOption("--output <path>", "new private summary JSON outside git")
 .action(async (options: { input: string; output: string }) => {
  try {
   const input = await readPrivateJson(options.input);
   const report = summarizeShadow(input);
   await writeShadowReport(options.output, report);
   process.stdout.write(`Shadow pilot ${report.status}; ${report.jobCount}/10 jobs. Local gate remains authoritative. Private summary saved.\n`);
   process.exitCode = report.status === "failed" ? 1 : 0;
  } catch { process.stderr.write("Shadow summary failed; inspect private inputs/output.\n"); process.exitCode = 1; }
 });

remoteTest.command("report-checks")
 .description("Report each terminal ci-test receipt in the outbox as a clawbox/<profile> check run on its exact commit")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .option("--job <id>", "redeliver one job's receipt, updating its existing check run")
 .action(async (options: { config?: string; job?: string }) => {
  try {
   const { config } = loadConfig(resolveConfigPath(options.config, process.env, process.cwd()));
   const summary = await runCheckReporter(config, options.job === undefined ? {} : { job: options.job });
   process.stdout.write(`Check reporter: ${summary.reported.length} reported, ${summary.stale.length} stale, ${summary.refused.length} refused, ${summary.failed.length} failed.\n`);
   for (const refusal of summary.refused) process.stderr.write(`refused ${refusal.jobId}: ${refusal.code}\n`);
   for (const failure of summary.failed) process.stderr.write(`failed ${failure.jobId}: ${failure.message}\n`);
   process.exitCode = summary.failed.length === 0 ? 0 : 1;
  } catch (error) {
   process.stderr.write(`ranger remote-test report-checks: ${error instanceof Error ? error.message : String(error)}\n`);
   process.exitCode = 1;
  }
 });

remoteTest.command("baseline")
 .description("Inspect capacity; --run explicitly grants one bounded non-graphical workload")
 .requiredOption("--profile <path>", "reviewed operator-local baseline JSON configuration")
 .requiredOption("--output <path>", "new private JSON report outside git repositories")
 .option("--ssh <target>", "configured SSH alias or user@host; otherwise inspect this host")
 .option("--run", "explicitly grant the workload after successful capacity/health preflight", false)
 .action(async (options: { profile: string; output: string; ssh?: string; run: boolean }) => {
  try {
   const profilePath = await privateOperatorPath(options.profile, true);
   const config = validateBaselineConfig(JSON.parse(await readFile(profilePath, "utf8")));
   const adapter = options.ssh ? sshCommandAdapter(options.ssh) : localCommandAdapter();
   // Reserve an owner-only, exclusive destination before ANY probe or workload.
   const outcome: { exitCode: 0 | 1 } = { exitCode: 1 };
   await writePrivateBaselineReport(options.output, async () => {
    const result = await runBaseline(config, { run: options.run, metrics: createCommandMetrics(adapter), transport: options.ssh ? { kind: "ssh", target: options.ssh } : { kind: "local" } });
    outcome.exitCode = result.exitCode;
    return result.report;
   });
   process.stdout.write(`Baseline report saved (${options.run ? "run" : "capacity"}; ${outcome.exitCode === 0 ? "complete" : "required measurements failed"}).\n`);
   process.exitCode = outcome.exitCode;
  } catch (error) {
   process.stderr.write(`ranger remote-test baseline: ${error instanceof Error ? error.message : String(error)}\n`);
   process.exitCode = 1;
  }
 });

program
 .command("scout")
 .description(
  "Read-only frontier/audit/HITL digest across registered maps (zero graph writes)",
 )
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .option("-j, --json", "emit machine-readable JSON")
 .action(async (options: { config: string | undefined; json: boolean }) => {
  try {
   const report = await runScout({
    config: options.config,
    json: options.json,
   });
   process.stdout.write(
    options.json ? renderJson(report) + "\n" : renderText(report) + "\n",
   );
   const failed = report.maps.some((m) => !m.ok);
   process.exit(failed ? 2 : 0);
  } catch (error) {
   process.stderr.write(
    `ranger scout: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("walk")
 .description(
  "Headless tick: claim decided research + implement frontier nodes (announce-fail-closed, race-safe), spawn detached run-node workers, then sweep (crash recovery + the merge desk)",
 )
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { config: string | undefined }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runWalk(configPath)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger walk: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("approve-node <id>")
 .requiredOption("--map <map>", "registered map repo#root")
 .requiredOption("--approval-version <hash>", "node version shown on the approval card")
 .option("--dry-run", "validate without approving")
 .option("-c, --config <path>", "path to ranger.yaml")
 .action(async (id: string, options: { map: string; approvalVersion: string; dryRun?: boolean; config?: string }) => {
  const { config } = loadConfig(resolveConfigPath(options.config, process.env, process.cwd()));
  const map = pickMap(config, options.map);
  process.stdout.write(JSON.stringify(await approveNode({ config, map, id, version: options.approvalVersion, dryRun: options.dryRun })) + "\n");
 });

program
 .command("stop-node <id>")
 .description(
  "Operator verb: stop one exact active worker generation of a node. Prints one JSON result (state: stopped | already-stopped | stopping | unknown | superseded | not-active | refused); exits 0 only for stopped and already-stopped. `resume-node` restarts it",
 )
 .requiredOption("-m, --map <owner/name#root>", "registered map repo#root")
 .requiredOption("--generation <n>", "the worker generation to stop, as recorded in the journal")
 .option("--grace-ms <ms>", "how long to wait for a graceful exit before SIGKILL")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (id: string, options: { map: string; generation: string; graceMs?: string; config: string | undefined }) => {
  const configPath = resolveConfigPath(options.config, process.env, process.cwd());
  const { config, journal } = loadCtx(configPath);
  try {
   const result = await stopNode(
    { config, journal, graceMs: options.graceMs === undefined ? undefined : Number(options.graceMs) },
    { nodeId: id, map: options.map, generation: /^\d+$/.test(options.generation) ? Number(options.generation) : Number.NaN },
   );
   process.stdout.write(JSON.stringify(result) + "\n");
   process.exitCode = result.ok ? 0 : 1;
  } finally {
   journal.close();
  }
 });

program
 .command("tick")
 .description(
  "One bounded autonomous pass (design §1): escalation cards (design §5) then the walk claim phase — so HITL/provisioning cards are posted/edited on the schedule, not just by the daily digest. The launchd tick runs this.",
 )
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { config: string | undefined }) => {
  const result = await runTick(resolveConfigPath(options.config, process.env, process.cwd()));
  (result.exitCode === 1 ? process.stderr : process.stdout).write(result.report);
  process.exit(result.exitCode);
 });

// Scheduled jobs (node #301): a Reflex fire enqueues, the tick starts the run.
const job = program
 .command("job")
 .description("Scheduled jobs (ranger.yaml `jobs`): a skill ranger runs on a resource lane, reported to the run ledger");

/** `ranger job enqueue` without process I/O: exit 0 queued or already queued, 1 refused. */
export function runJobEnqueue(
 name: string,
 configPath: string,
 deps: { loadCtx?: typeof loadCtx; now?: () => Date; params?: string[] } = {},
): { exitCode: number; report: string } {
 let ctx: ReturnType<typeof loadCtx>;
 try {
  ctx = (deps.loadCtx ?? loadCtx)(configPath);
 } catch (error) {
  return { exitCode: 1, report: `ranger job enqueue: ${error instanceof Error ? error.message : String(error)}\n` };
 }
 try {
  const params: Record<string, string> = {};
  for (const param of deps.params ?? []) {
   const match = /^([a-z][a-zA-Z-]*)=(.+)$/s.exec(param);
   if (!match?.[1] || !match[2] || match[1] in params) throw new JobError("params must be distinct name=value pairs");
   params[match[1]] = match[2];
  }
  const queued = enqueueJob(ctx.config, ctx.journal, name, deps.now?.() ?? new Date(), params);
  return { exitCode: 0, report: JSON.stringify(queued) + "\n" };
 } catch (error) {
  return { exitCode: 1, report: `ranger job enqueue: ${error instanceof Error ? error.message : String(error)}\n` };
 } finally {
  ctx.journal.close();
 }
}

job
 .command("enqueue")
 .description("Queue one run of a declared job; a second enqueue before it starts is a no-op. The next tick starts it when its lane is free.")
 .argument("<name>", "job name from ranger.yaml jobs")
 .option("--param <name=value...>", "durable ivy-think parameters")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action((name: string, options: { config: string | undefined; param?: string[] }) => {
  const result = runJobEnqueue(name, resolveConfigPath(options.config, process.env, process.cwd()), { params: options.param });
  (result.exitCode === 0 ? process.stdout : process.stderr).write(result.report);
  process.exit(result.exitCode);
 });

job
 .command("run")
 .description("Detached job supervisor the tick spawns: runs the job's skill session and reports the run")
 .argument("<run-id>", "job run id from the journal")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (runId: string, options: { config: string | undefined }) => {
  const { config, journal } = loadCtx(resolveConfigPath(options.config, process.env, process.cwd()));
  try {
   holdAwake();
   const outcome = await runJob(Number(runId), { config, journal } satisfies RunJobContext);
   process.stdout.write(JSON.stringify(outcome, null, 2) + "\n");
   process.exit(outcome.status === "succeeded" || outcome.status === "deferred" ? 0 : outcome.status === "refused" ? 1 : 2);
  } catch (error) {
   process.stderr.write(`ranger job run: ${error instanceof Error ? error.message : String(error)}\n`);
   process.exit(error instanceof JobError ? 1 : 2);
  } finally {
   journal.close();
  }
 });

job
 .command("list")
 .description("Job runs in the journal, oldest first")
 .option("--studio", "Studio directory, daily budgets and ivy-think runs")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action((options: { config: string | undefined; studio?: boolean }) => {
  const { config, journal } = loadCtx(resolveConfigPath(options.config, process.env, process.cwd()));
  try {
   const runs = journal.listJobRuns();
   const studio = options.studio ? findJob(config, "ivy-think").studio : undefined;
   if (options.studio && !studio) throw new JobError("ivy-think has no Studio configuration");
   const result = studio ? { directory: expandHome(studio.dir), dailyRuns: studio.dailyRuns, runs: runs.filter(run => run.name === "ivy-think") } : runs;
   process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  }
  finally { journal.close(); }
 });

program
 .command("run-node")
 .description(
  "Detached worker supervisor: worktree, worker session, then the kind SOP — research (findings → gated close) or implement (tests → PR → sage → merge card → gated close after the principal's merge)",
 )
 .option("--generation <number>", "reserved worker generation", Number)
 .argument("<id>", "node id to execute")
 .option("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (id: string, options: { map?: string; config: string | undefined; generation?: number }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   // The worker, sage rounds and probe tier must not run on a sleeping host.
   holdAwake();
   process.stdout.write((await runRunNode(id, options.map, configPath, {}, options.generation)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger run-node: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(error instanceof WriteGateError ? 2 : 1);
  }
 });

program
 .command("sweep")
 .description(
  "Reconcile the journal against reality (crashed workers, stale claims)",
 )
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { config: string | undefined }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runSweep(configPath)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger sweep: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("merge-gate")
 .description(
  "Operator verb: the merge desk's gate (CI, mergeable, base, sage review and probes at the live head) for one node's PR; exit 0 only when it passes at --sha, 2 otherwise. Reads only",
 )
 .argument("<id>", "node id")
 .requiredOption("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .requiredOption("--sha <sha>", "the head the merge is pinned to")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (id: string, options: { map: string; sha: string; config: string | undefined }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   const result = await runMergeGate(id, options.map, options.sha, configPath);
   if (!result.ok) {
    process.stderr.write(result.text + "\n");
    process.exit(2);
   }
   process.stdout.write(result.text + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger merge-gate: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("record-review")
 .description(
  "Operator verb: record a sage review run outside ranger as ranger's next review round on one node's PR, so the merge gate reads it. --verdict is the saved stdout of `sage review <pr> --post --emit-verdict-block`, which ranger takes as the operator's attestation; exit 2, nothing posted, unless its verdict block names the PR's live head",
 )
 .argument("<id>", "node id")
 .requiredOption("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .requiredOption("--verdict <file>", "sage's saved stdout, or - for stdin")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (id: string, options: { map: string; verdict: string; config: string | undefined }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   const sageOutput = options.verdict === "-" ? await Bun.stdin.text() : await readFile(options.verdict, "utf8");
   const result = await runRecordReview(id, options.map, sageOutput, configPath);
   if (!result.ok) {
    process.stderr.write(result.text + "\n");
    process.exit(2);
   }
   process.stdout.write(result.text + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger record-review: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("merge-desk")
 .description(
  "Operator verb: run one map's merge desk now, as the tick's desk phase does — a merged PR's node starts its close, a passing PR gets its merge card",
 )
 .requiredOption("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .option("--settle", "first wait (up to 90 s) until GitHub has computed mergeability for every awaiting-merge PR on the map, as after a merge moved the base")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { map: string; config: string | undefined; settle?: boolean }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runMergeDeskNow(options.map, configPath, options.settle === true)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger merge-desk: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("resume-node")
 .description(
  "Operator verb: put a parked/failed node back in motion — the row returns to claimed and a detached run-node resumes it (the implement lane resumes from its PR)",
 )
 .argument("<id>", "node id to resume")
 .option("-m, --map <owner/name#root>", "map repo or repo#root (optional; inferred from the journal row)")
 .option("--force", "resume even while another implement worker holds the lane")
 .option("--when-free", "queue a resume FIFO when its implement lane is held")
 .option("--cancel", "remove a queued resume")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .option("--attest-replay <checkpoint..head>", "authorize additional commits on this exact preserved checkpoint replay after inspecting the full head")
 .option("--reset-recovery", "reset the persisted retry budget after operator intervention")
 .action(async (id: string, options: ResumeNodeOptions & { map?: string; config?: string }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runResumeNode(id, options.map, configPath, options)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger resume-node: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("build-now")
 .description(
  "Operator verb (node #58): claim one walkable frontier node under the bot identity and start its run-node now — the walk's own claim for one node; refuses HITL, off-frontier, skip-listed, vetoed or in-flight nodes, a spent spawn cap, a paused run, and a held implement lane unless --force",
 )
 .argument("<id>", "node id to build")
 .requiredOption("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .option("--placement <json>", "approved SSH target, preferences and exclusions", parsePlacement)
 .option("--force", "start beside whatever holds the implement lane")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (id: string, options: { map: string; config: string | undefined; force?: boolean; placement?: PlacementIntent }) => {
  try {
   if (!/^\d+$/.test(id)) throw new Error(`node id must be numeric, got ${id}`);
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   const { result, out } = await runBuildNow(id, options.map, configPath, options.force, options.placement);
   process.stdout.write(out + "\n");
   // Claimed but nothing spawned (RANGER_NO_SPAWN, or a failed spawn): the
   // row holds the node with no worker, so this is not a start.
   if (result.pid === null) {
    process.stderr.write(
     `ranger build-now: claimed #${id} but no run-node was started — \`ranger run-node ${id} --map ${mapKey(result)}\` starts it\n`,
    );
    process.exitCode = BUILD_NOW_NOT_STARTED;
   }
  } catch (error) {
   process.stderr.write(
    `ranger build-now: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(error instanceof WriteGateError ? 2 : 1);
  }
 });

program
 .command("resume-run")
 .description("Operator verb: clear the dead-man pause (claiming resumes on the next tick)")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action((options: { config: string | undefined }) => {
  const configPath = resolveConfigPath(options.config, process.env, process.cwd());
  process.stdout.write(runResumeRun(configPath) + "\n");
 });

program
 .command("drain")
 .description(
  "Operator verb (node #165): stop new implement claims on every visual-lane map (--lane visual, one machine-wide switch), or every new claim on one headless map (--map); --off lifts it. Sweeps, the merge desk, queued resumes and jobs keep running",
 )
 .option("--lane <lane>", "drain the visual lane (the only lane drained as one switch)")
 .option("-m, --map <owner/name#root>", "drain one headless-lane map")
 .option("--off", "lift the drain")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { lane?: string; map?: string; off?: boolean; config: string | undefined }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write(await runDrain(configPath, options) + "\n");
  } catch (error) {
   process.stderr.write(`ranger drain: ${error instanceof Error ? error.message : String(error)}\n`);
   process.exit(1);
  }
 });

program
 .command("trust-git")
 .description(
  "Operator verb (node #81): list every change to the canonical checkout's git config and hooks since ranger last saw them clean, with the current state's hash; --hash <it> records exactly that state as known-good (run-nodes park on any change)",
 )
 .requiredOption("-m, --map <owner/name#root>", "map repo#root (repo alone only when unique)")
 .option("--hash <sha256>", "adopt the state only while it still hashes to this (from the listing)")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { map: string; config: string | undefined; hash?: string }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runTrustGit(options.map, configPath, options.hash)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger trust-git: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("budget")
 .description("Show what spent the GitHub budget in a period, per calling component (#493)")
 .option("--since <when>", "start: a duration back from now (90m, 2d) or a timestamp", "24h")
 .option("--until <when>", "end: a duration back from now or a timestamp (default: now)")
 .option("--json", "print the report as JSON")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action((options: { since: string; until?: string; json?: boolean; config: string | undefined }) => {
  try {
   const now = new Date();
   const since = parsePeriodStart(options.since, now);
   const until = options.until === undefined ? now : parsePeriodStart(options.until, now, "--until");
   if (since > until) throw new Error(`--since ${since.toISOString()} is after --until ${until.toISOString()}`);
   const { config } = loadConfig(resolveConfigPath(options.config, process.env, process.cwd()));
   const report = buildUsageReport(githubUsageDirectory(expandHome(config.state.journalPath)), since, until);
   process.stdout.write(`${options.json === true ? JSON.stringify(report, null, 2) : renderUsageReport(report)}\n`);
  } catch (error) {
   process.stderr.write(`ranger budget: ${error instanceof Error ? error.message : String(error)}\n`);
   process.exit(1);
  }
 });

program
 .command("journal")
 .description("Inspect the journal (workers, events, health)")
 .option("--repo <repo>", "filter by map repo")
 .option("--node <id>", "one node's workers, escalations and events only, with each worker's log file")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .action(async (options: { repo?: string; node?: string; config: string | undefined }) => {
  try {
   if (options.node !== undefined && !/^\d+$/.test(options.node)) throw new Error(`--node must be a numeric id, got ${options.node}`);
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   process.stdout.write((await runJournal(options.repo, configPath, options.node)) + "\n");
  } catch (error) {
   process.stderr.write(
    `ranger journal: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

program
 .command("escalate")
 .description(
  "Escalation desk (design §5): post/edit HITL + provisioning cards in each map's Discord thread (announce-once, edit-not-repost, age-banded); --digest emits the daily aged-cards + audit + budget digest. Graph-read-only.",
 )
 .option("--digest", "emit the daily digest instead of the cards pass")
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .option("-j, --json", "emit machine-readable JSON")
 .action(
  async (options: { digest: boolean; config: string | undefined; json: boolean }) => {
   try {
    const configPath = resolveConfigPath(options.config, process.env, process.cwd());
    const { config } = loadConfig(configPath);
    const journal = openJournal(config);
    // Test seam: RANGER_NOW injects the clock (age-banding tests).
    const now = process.env.RANGER_NOW
     ? new Date(process.env.RANGER_NOW)
     : undefined;
    const result = options.digest
     ? await runDigest(config, journal, now === undefined ? {} : { now })
     : await escalateMaps(config, journal, now === undefined ? {} : { now });
    journal.close();
    process.stdout.write(
     options.json
      ? JSON.stringify(result, null, 2) + "\n"
      : renderEscalateText(result) + "\n",
    );
    const failed = result.maps.some((m) => !m.ok);
    process.exit(failed ? 2 : 0);
   } catch (error) {
    process.stderr.write(
     `ranger escalate: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
   }
  },
 );

program
 .command("serve")
 .description(
  "Local read-only dashboard (#37): the current job, the next in queue, autonomous nodes, and open grillings with a button that opens an interactive session",
 )
 .option("-c, --config <path>", "path to ranger.yaml (fallback: $RANGER_CONFIG, then ~/.config/ranger/ranger.yaml)")
 .option("-p, --port <port>", "port on 127.0.0.1 (default: serve.port, 7311)")
 .option("--open", "open the dashboard in the browser")
 .action((options: { config: string | undefined; port?: string; open?: boolean }) => {
  try {
   const configPath = resolveConfigPath(options.config, process.env, process.cwd());
   const { config } = loadConfig(configPath);
   const port = options.port === undefined ? undefined : Number(options.port);
   if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1024 || port > 65535)
   ) {
    throw new Error(`--port must be an integer from 1024 to 65535, got ${options.port}`);
   }
   const { url } = startServe({ config, configPath, port, open: options.open });
   process.stdout.write(`ranger serve: ${url} (Ctrl-C stops it)\n`);
  } catch (error) {
   process.stderr.write(
    `ranger serve: ${error instanceof Error ? error.message : String(error)}\n`,
   );
   process.exit(1);
  }
 });

if (import.meta.main) program.parseAsync(process.argv).catch((error) => {
 process.stderr.write(
  `ranger: ${error instanceof Error ? error.message : String(error)}\n`,
 );
 process.exit(1);
});
