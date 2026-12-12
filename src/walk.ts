import { matchesPlacementBrief } from "./remote-test/placement-intent.ts";
import { planningGate } from "./planning-gate.ts";
import { hasMergeConflict } from "./forge.ts";
import { conflictResume, promotedConflictReason } from "./resume-priority.ts";
import { resolveNodeSelector, workerPreflight, type DispatchDeps } from "./node-dependency.ts";
import { cachedProbe } from "./endpoint.ts";
import { startOwnedWorker, FRESH_START_FAILURE, startFailureOutcome } from "./node-ownership.ts";
import { implementLane, type ImplementLane } from "./lanes.ts";
import { processResumeQueue } from "./resume.ts";
import { busyLoadFor, hostBusy, type HostLoad } from "./host-load.ts";
import { graphReadToken, laneCredentialRefusal, lanePort, type ReadGate } from "./forge-lanes.ts";
import { GateError, tokenBatch, type ResolvedToken } from "./token-gate.ts";
import { lastImplementMaps, recordImplementStart, mapKey, implementMapOrder, readDrains } from "./maps.ts";
import { join } from "node:path";
import { spawnRunNodeDetached, type SpawnRunNodeArgs } from "./spawn.ts";
import { principalLoginForRepo, type RangerConfig, type RangerMapConfig, type WalkMode } from "./config.ts";
import { cachedRootAuthor, needsRootAuthor, readRootAuthor } from "./root-author.ts";
import { DiscordAnnouncer, type AnnounceContext, type AnnounceResult } from "./announce.ts";
import { BudgetDeferral, budgetPolicy } from "./budget.ts";
import { readFrontier } from "./frontier-cache.ts";
import { RunMemo } from "./run-memo.ts";
import { runCmd } from "./exec.ts";
import { GRAPH_CALL_TIMEOUT_MS } from "./graph.ts";
import { GraphWriteError, graphClaim, type ClaimResult } from "./graph-write.ts";
import {
 assertWriteIdentity,
 WriteGateError,
} from "./identity.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import { ClaimLockBusy, withClaimLock } from "./claim-lock.ts";
import type { OwnedCheck } from "./lock.ts";
import { classifyFrontier, loadProbeRegistry } from "./route.ts";
import { researchCloseProbeRefusal, type ProbeRecord } from "./close-probes.ts";
import type { ForgePort, ForgeReadPort } from "./forge.ts";
import { vsaGate } from "./vsa-gate.ts";
import { probeRequeueCandidates, requeueProbes, type ProbeRequeueResult } from "./probe-requeue.ts";
import { sweepMap, type SweepMapResult } from "./sweep.ts";
import { emptyJobPass, jobPass, jobsPending, type JobPassResult, type SpawnJobArgs } from "./jobs.ts";
import { intakePass, type IntakeContext, type IntakeResult } from "./intake.ts";
import { gateProposeReads, ratifyPass, rebuildVetoes, type RatifyResult } from "./ratify.ts";
import { refuseProposalCard } from "./card-sync.ts";
import { githubReleaseReads, watchReleases, type ReleaseReads } from "./release.ts";
import {
 drainGate,
 freshCandidates,
 walkableCandidates,
 freshClaimRefusal,
 implementCandidates,
 planTick,
 researchCandidates,
 selectCandidates,
} from "./candidates.ts";

export { implementCandidates, planTick, researchCandidates, selectCandidates };

export interface WalkMapResult {
 repo: string;
 walkMode: WalkMode;
 gated: boolean;
 gateReason?: string;
 announced: string[];
 claimed: string[];
 spawnCapExhausted: boolean;
 hostBusy?: string;
 paused: boolean;
 drained?: string;
 auditMs?: number;
 errors: string[];
 sweep?: SweepMapResult;
}

export interface WalkResult {
 maps: WalkMapResult[];
 spawnCapPerDay: number;
 probeRequeues: ProbeRequeueResult;
 intake: IntakeResult;
 ratify: RatifyResult;
 jobs?: JobPassResult;
}

export interface WalkContext extends DispatchDeps {
 config: RangerConfig;
 configPath: string;
 journal: Journal;
 spawnRunNode?: (args: SpawnRunNodeArgs) => Promise<number | null>;
 announce?: AnnounceFn;
 claim?: ClaimFn;
 now?: () => Date;
 github?: ForgePort;
 readGate?: ReadGate;
 intakeClient?: IntakeContext["clientFor"];
 intakeClaude?: IntakeContext["claude"];
 hostLoad?: HostLoad;
 maintenance?: "sweep" | { desk: string };
 spawnJob?: (args: SpawnJobArgs) => Promise<number | null>;
 releases?: ReleaseReads;
 memo?: RunMemo;
}

/** Is this resource lane held? (awaiting-merge does not hold it.) */
export function implementLaneBusy(journal: Journal, lane: ImplementLane): boolean {
 return journal.laneHolder(lane) !== null;
}

/** Post a claim announce on the map's Discord channel (the walk's one path). */
export type AnnounceFn = (map: RangerMapConfig, ctx: AnnounceContext) => Promise<AnnounceResult>;
export const discordAnnounce: AnnounceFn = (map, ctx) => DiscordAnnouncer.fromMap(map).announce(ctx);

/** Claim one node under the bot identity (`graphClaim`'s shape, injectable). */
export type ClaimFn = (
 repo: string,
 id: string,
 identity: string,
 token: string,
 opts: { timeoutMs: number },
) => Promise<ClaimResult>;

export interface ClaimNodeArgs extends DispatchDeps {
 placement?: import("./remote-test/placement-intent.ts").PlacementIntent;
 config?: RangerConfig;
 journal: Journal;
 map: RangerMapConfig;
 node: { id: string; title: string; kind: string; body?: string; probes?: readonly ProbeRecord[] };
 lane: "implement" | "research";
 botIdentity: string;
 token: string;
 cliEntry: string;
 configPath: string;
 announceRequired?: boolean;
 announce?: AnnounceFn;
 claim?: ClaimFn;
 spawnRunNode?: (args: SpawnRunNodeArgs) => Promise<number | null>;
 now?: () => Date;
 owned?: OwnedCheck;
 forge?: Pick<ForgeReadPort, "issueCreatedAt">;
}

export type ClaimNodeOutcome =
 | { claimed: true; messageId: string | null; announceError: string | null; pid: number | null }
 | {
    claimed: false;
    messageId: string | null;
    error: string;
    holder?: string | null;
    refusedBy?: "vsa";
   };

/**
 * One node from announce to a running worker: announce → `announced` event →
 * claim (race-safe) → spawn count → a fresh `claimed` row → detached
 * run-node → `claimed` event. The walk and `ranger build-now` (node #58)
 * both call this under the claim lock; each checks its own gates (pause, cap,
 * veto, lane) first.
 */
export async function claimNode(args: ClaimNodeArgs): Promise<ClaimNodeOutcome> {
 const { journal, map, node, botIdentity, token } = args;
 const now = () => args.now?.() ?? new Date();
 const owned = args.owned ?? (() => {});
 owned();
 if (!matchesPlacementBrief(node.body, args.placement)) {
  return { claimed: false, messageId: null, error: "This brief requires its confirmed placement" };
 }
 const previous = journal.getWorker(node.id, map.repo);
 const startHold = journal.listWorkers(map.repo, map.root).find(row => row.status === "parked" && row.outcome?.includes(FRESH_START_FAILURE));
 if (startHold !== undefined) return { claimed: false, messageId: null,
  error: `map ${mapKey(map)} fresh claims held after worker start failure on #${startHold.nodeId}; resume or release that node before claiming more work` };
 const refusal = freshClaimRefusal(map, node.id, previous);
 if (refusal !== null) return { claimed: false, messageId: null, error: refusal };
 const journalOnce = (kind: "refused" | "vsa-waived", detail: string) => {
  const journaled = detail.slice(0, 400);
  if (journal.lastEventDetail(kind, map.repo, node.id) !== journaled) {
   journal.recordEvent(kind, { nodeId: node.id, repo: map.repo, detail: journaled });
  }
 };
 const probeRefusal = researchCloseProbeRefusal(node.kind, node.probes, map.base);
 if (probeRefusal !== null) {
  const detail = `#${node.id} claim refused: ${probeRefusal}`;
  journalOnce("refused", detail);
  return { claimed: false, messageId: null, error: detail };
 }
 const vsa = await vsaGate({ config: args.config, map, node, token, forge: args.forge, cache: journal });
 if (vsa !== null && "refused" in vsa) {
  const detail = `#${node.id} claim refused by the VSA gate: ${vsa.refused}`;
  journalOnce("refused", detail);
  return { claimed: false, messageId: null, error: detail, refusedBy: "vsa" };
 }
 if (vsa !== null) journalOnce("vsa-waived", `#${node.id} claimed without an ISC citation: ISC: none (${vsa.waived})`);
 const planning = map.planning ? await planningGate(map, journal, now) : null;
 if (planning) {
  owned();
  const refusal = planning.refusal(node.id, false);
  if (refusal) return { claimed: false, messageId: null, error: refusal };
 }
 let messageId: string | null = null;
 let announceError: string | null = null;
 try {
  const announced = await (args.announce ?? discordAnnounce)(map, {
   repo: map.repo,
   root: map.root,
   nodeId: node.id,
   nodeTitle: node.title,
  });
  messageId = announced.messageId;
 } catch (error) {
  announceError = error instanceof Error ? error.message : String(error);
  if (args.announceRequired !== false) {
   return {
    claimed: false,
    messageId: null,
    error: `#${node.id} announce failed (${announceError}) — claim refused`,
   };
  }
 }
 if (messageId !== null) {
  journal.recordEvent("announced", {
   nodeId: node.id,
   repo: map.repo,
   detail: messageId,
  });
 }

 const finalGate = planning ? await planningGate(map, journal, now) : null;
 owned();
 if (planning && !finalGate) return { claimed: false, messageId, error: "planning configuration changed" };
 const plannedRefusal = finalGate?.refusal(node.id, true);
 if (plannedRefusal) return { claimed: false, messageId, error: plannedRefusal };
 const reservation = recordFreshClaim(args, messageId, now(), previous);
 if (reservation === null) return { claimed: false, messageId, error: `#${node.id} ownership changed during claim; skipped` };
 let claim: ClaimResult;
 try {
  claim = await (args.claim ?? graphClaim)(map.repo, node.id, botIdentity, token, { timeoutMs: GRAPH_CALL_TIMEOUT_MS });
 } catch (error) {
  journal.updateReservation(node.id, map.repo, reservation.generation, {
   status: "parked", outcome: startFailureOutcome(reservation.row.outcome,
    `graph claim result unknown (${String(error)}); verify the claim, then resume or release node ${node.id}`, true),
  });
  throw error;
 }

 if (!claim.held) {
  journal.updateReservation(node.id, map.repo, reservation.generation, { status: "released", outcome: `claim held by ${claim.holder ?? "another session"}` });
  return {
   claimed: false,
   messageId,
   holder: claim.holder ?? null,
   error: `#${node.id} claim race lost to ${claim.holder ?? "another session"} — skipped`,
  };
 }
 owned();
 journal.assertGeneration(node.id, map.repo, reservation.generation, "spawn claimed worker");

 const pid = await startOwnedWorker({ journal, row: reservation.row, generation: reservation.generation, now: now(), freshClaim: true,
  preflight: () => workerPreflight({ worktree: null, phase: null, lane: args.lane }, map, args),
  spawn: generation => (args.spawnRunNode ?? spawnRunNodeDetached)({
  generation,
  nodeId: node.id,
  repo: map.repo,
  root: map.root,
  cliEntry: args.cliEntry,
  configPath: args.configPath,
 }) });
 if (pid !== null) {
  journal.recordSpawn(now());
  if (args.lane === "implement") recordImplementStart(journal, map);
 }
 journal.recordEvent("claimed", {
  nodeId: node.id,
  repo: map.repo,
  detail: `by ${botIdentity}${announceError === null ? "" : ` (announce failed: ${announceError})`}`,
 });
 return { claimed: true, messageId, announceError, pid };
}

function recordFreshClaim(args: ClaimNodeArgs, messageId: string | null, at: Date, previous: WorkerRow | null) {
 const { journal, map, node } = args;
 const inserted = previous === null && journal.insertWorker({ nodeId: node.id, repo: map.repo, root: map.root, status: "claimed" });
 const row = previous ?? (inserted ? journal.getWorker(node.id, map.repo) : null);
 if (row === null) return null;
 const generation = journal.reserveWorker(row, {
  attempts: 0,
  pid: null,
  messageId,
  lane: args.lane,
  workerPgid: null,
  phase: null,
  prNumber: null,
  reviewRound: 0,
  verdictSha: null,
  verdictBlockers: null,
  mergeMessageId: null,
  outcome: null,
  finishedAt: null,
  substrate: null,
  proposalCommentId: null,
 }, at, { map, placement: args.placement });
 const reserved = generation === null ? null : journal.getWorker(node.id, map.repo);
 return reserved === null || generation === null ? null : { row: reserved, generation };
}

/**
 * The headless tick (design §1, build-path step 3) — one bounded pass:
 *
 * per map → gate (write token + not-principal + walk mode + pause state) →
 * sweep liveness → priority probe requeues → merge desk and its send-backs
 * → ratify open proposals (node #250; a principal 👎 vetoes, node #240) → queued resumes;
 * then, per map again →
 * pause and drain re-read under the claim lock → derive + classify frontier
 * → vetoes rebuilt from GitHub for propose research nodes (node #240)
 * → research-lane candidates → announce (fail-closed)
 * → claim (race-safe) → spawn a detached `ranger run-node`. Sweeps go first so
 * a send-back takes its implement lane before queued resumes or fresh claims.
 * Last, the intake pass (node #247) drafts a card for each principal
 * @-mention in a map thread, and its gate (node #251) files a draft on the
 * principal's 👍 and discards one on the principal's ❌.
 *
 * Stateless over the graph: everything topological is re-derived per pass.
 */
export async function walk(ctx: WalkContext): Promise<WalkResult> {
 ctx = { ...ctx, endpointProbe: cachedProbe(ctx.endpointProbe), nodeSelector: resolveNodeSelector(ctx) };
 const { config, journal } = ctx;
 const memo = ctx.memo ?? new RunMemo();
 const deskOnly = typeof ctx.maintenance === "object";
 const registry = loadProbeRegistry();
 const result: WalkResult = {
  maps: [],
  spawnCapPerDay: config.workers.spawnCapPerDay,
  probeRequeues: { resumed: [], pending: [], errors: [], lanes: [] },
  intake: { threads: [] },
  ratify: { read: [], closing: [], vetoed: [], recovered: [], deferred: [], errors: [] },
 };
 const cliEntry = join(import.meta.dir, "cli.ts");
 const lanesTakenThisTick = new Set<ImplementLane>();
 const transientGates = new Set<RangerMapConfig>();
 const targets = new Map<string, ForgePort>();
 const targetFor = (repo: string): ForgePort => {
  let target = targets.get(repo);
  if (target === undefined) targets.set(repo, target = ctx.github ?? lanePort(config, repo));
  return target;
 };
 const ports = new Map<string, ForgePort>();
 const prReads = new Map<string, ReturnType<ForgePort["getPr"]>>();
 const getPr: ForgePort["getPr"] = (repo, number, token) => {
  const key = `${repo}#${number}`;
  const cached = prReads.get(key);
  if (cached !== undefined) return cached;
  const pending = targetFor(repo).getPr(repo, number, token);
  prReads.set(key, pending);
  return pending;
 };
 const portFor = (repo: string): ForgePort => {
  let port = ports.get(repo);
  if (port === undefined) {
   port = new Proxy(targetFor(repo), {
    get(target, key) {
     if (key === "getPr") return getPr;
     const value = Reflect.get(target, key);
     return typeof value === "function" ? value.bind(target) : value;
    },
   });
   ports.set(repo, port);
  }
  return port;
 };
 const reads = tokenBatch(config, ctx.readGate);
 const readGate: ReadGate = async (_config, repo) => ({ token: await reads(repo) });
 const priorityLanes = new Set<ImplementLane>();

 const order = implementMapOrder(config.maps, lastImplementMaps(journal), implementLane);
 const sweepPhase = (
  w: { map: RangerMapConfig; token: string; botIdentity: string; graphToken: ResolvedToken },
  phase: "liveness" | "desk" | "recovery",
  conflicts?: "collect" | "skip",
 ): Promise<SweepMapResult> =>
  sweepMap({
   config,
   journal,
   map: w.map,
   token: w.token,
   botIdentity: w.botIdentity,
   graphToken: w.graphToken,
   github: portFor(w.map.repo),
   phase, conflicts, deferRespawns: phase === "liveness",
   now: ctx.now,
   endpointProbe: ctx.endpointProbe, endpointLookup: ctx.endpointLookup, nodeSelector: ctx.nodeSelector,
   reservedLanes: priorityLanes,
   respawn: spawnNode,
  });
 const spawnNode = (nodeId: string, repo: string, root: number, generation: number) =>
  (ctx.spawnRunNode ?? spawnRunNodeDetached)({ nodeId, repo, root, generation, cliEntry, configPath: ctx.configPath });
 const maps: WalkMapResult[] = [];
 const mapResults = new Map<RangerMapConfig, WalkMapResult>();
 const walked: { map: (typeof order)[number]; mapResult: WalkMapResult; token: string; botIdentity: string; graphToken: ResolvedToken; errors: string[] }[] = [];

 for (const map of order) {
  const mapResult: WalkMapResult = {
   repo: map.repo,
   walkMode: map.walk,
   gated: false,
   announced: [],
   claimed: [],
   spawnCapExhausted: false,
   paused: journal.isPaused(),
   errors: [],
  };
  mapResults.set(map, mapResult);

  if (map.walk === "none") {
   mapResult.gated = true;
   mapResult.gateReason = "walk: none — this map is registered, not walked";
   maps.push(mapResult);
   continue;
  }

  const refusal = laneCredentialRefusal(config, map.repo);
  if (refusal !== null) {
   mapResult.gated = true;
   mapResult.gateReason = refusal;
   maps.push(mapResult);
   continue;
  }

  let token: string;
  let botIdentity: string;
  let graphToken: ResolvedToken;
  try {
   ({ token, botIdentity } = await assertWriteIdentity(config, map.repo, process.env, runCmd, memo));
   graphToken = await graphReadToken(config, map.repo, token, readGate);
  } catch (error) {
   mapResult.gated = true;
   mapResult.gateReason = error instanceof Error ? error.message : String(error);
   if ((error instanceof WriteGateError || error instanceof GateError) && error.transient) transientGates.add(map);
   maps.push(mapResult);
   continue;
  }

  if (journal.isPaused()) {
   mapResult.gated = true;
   mapResult.gateReason =
    "dead-man paused — claiming stopped; human resume-run required";
  }

  const errors: string[] = [];
  maps.push(mapResult);
  walked.push({ map, mapResult, token, botIdentity, graphToken, errors });
 }

 const retryMaps = walked.filter((w) => !w.mapResult.gated).map((w) => w.map);
 for (const row of probeRequeueCandidates(journal, retryMaps, config.workers.probeRequeues)) {
  const map = retryMaps.find((m) => m.repo === row.repo && m.root === row.root) as RangerMapConfig;
  priorityLanes.add(implementLane(map));
 }
 for (const { map, mapResult, token, botIdentity, graphToken, errors } of walked) {
  try {
   if (deskOnly) continue;
   mapResult.sweep = await sweepPhase({ map, token, botIdentity, graphToken }, "liveness");
  } catch (error) {
   errors.push(
    `sweep failed: ${error instanceof Error ? error.message : String(error)}`,
   );
  }
 }

 const priorityStarts: Awaited<ReturnType<typeof processResumeQueue>> = [];
 const queueMaps = () => order.map(map => {
  const w = walked.find(w => w.map === map);
  const m = mapResults.get(map);
  if (m === undefined) throw new Error(`missing map result for ${mapKey(map)}`);
  return { map, botIdentity: w?.botIdentity, token: w?.token, graphToken: w?.graphToken, gateReason: m.gateReason, gateTransient: transientGates.has(map), errors: w?.errors ?? m.errors };
 });
 await withClaimLock(journal, async owned => {
  for (const w of [...walked].sort((a, b) => mapKey(a.map).localeCompare(mapKey(b.map)))) {
   try { await sweepPhase(w, "desk", "collect"); }
   catch (error) { w.errors.push(`conflict discovery failed: ${String(error)}`); }
  }
  for (const entry of journal.listResumeQueue()) {
   const w = walked.find(w => w.map.repo === entry.repo && w.map.root === entry.root);
   const row = journal.getWorker(entry.nodeId, entry.repo);
   if (w === undefined || row?.prNumber == null || (row.lane !== "implement" || row.phase === "close")) continue;
   try {
    const pr = await getPr(entry.repo, row.prNumber, w.token);
    if (hasMergeConflict(pr) && !conflictResume(entry)) journal.setResumeReason(entry, promotedConflictReason(entry));
   } catch (error) { journal.recordEvent("sweep", { repo: entry.repo, nodeId: entry.nodeId, detail: `queued conflict discovery deferred: ${String(error)}` }); }
  }
  priorityStarts.push(...await processResumeQueue({ ...ctx, github: { getPr } }, queueMaps(), lanesTakenThisTick, owned, true));
 });
 for (const w of walked) {
  if (deskOnly) continue;
  try {
   const recovered = await sweepPhase(w, "recovery");
   w.mapResult.sweep?.respawned.push(...recovered.respawned);
  } catch (error) { w.errors.push(`recovery failed: ${String(error)}`); }
 }

 try {
  if (!deskOnly) result.probeRequeues = await withClaimLock(journal, (owned) => requeueProbes({
   config, journal, maps: retryMaps, nodeSelector: ctx.nodeSelector, endpointProbe: ctx.endpointProbe, endpointLookup: ctx.endpointLookup, now: ctx.now, limit: config.workers.probeRequeues, owned,
   spawn: spawnNode,
  }));
  priorityLanes.clear();
  for (const lane of result.probeRequeues.lanes) priorityLanes.add(lane);
 } catch (error) {
  result.probeRequeues.errors.push(String(error));
 }
 for (const lane of priorityLanes) lanesTakenThisTick.add(lane);

 for (const { map, mapResult, token, botIdentity, graphToken, errors } of walked) {
  if (typeof ctx.maintenance === "object" && mapKey(map) !== ctx.maintenance.desk) continue;
  const retryReservedIdleLane = priorityLanes.has(implementLane(map)) && journal.laneHolder(implementLane(map)) === null;
  if (retryReservedIdleLane) continue;
  try {
   const desk = await sweepPhase({ map, token, botIdentity, graphToken }, "desk", "skip");
   if (mapResult.sweep === undefined) mapResult.sweep = desk;
   else if (desk.mergeDesk !== undefined) mapResult.sweep.mergeDesk = desk.mergeDesk;
  } catch (error) {
   errors.push(`merge desk failed: ${error instanceof Error ? error.message : String(error)}`);
  }
 }

 for (const started of priorityStarts) {
  const sweep = walked.find(w => w.map.repo === started.repo && w.map.root === started.root)?.mapResult.sweep;
  if (sweep === undefined) continue;
  sweep.mergeDesk ??= { cards: [], merged: [], resumed: [], parked: [], pending: [], errors: [] };
  sweep.mergeDesk.resumed.push(started.nodeId);
 }
 if (ctx.maintenance !== undefined) {
  for (const w of walked) w.mapResult.errors = w.errors;
  result.maps = maps;
  return result;
 }

 try {
  result.ratify = await ratifyPass({
   config,
   journal,
   maps: walked.map(({ map, token, botIdentity }) => ({ map, token, botIdentity })),
   portFor: targetFor,
   spawn: spawnNode,
   refuseCard: (map, veto) => refuseProposalCard({ config, journal, map, veto }),
   ...(ctx.now === undefined ? {} : { now: ctx.now }),
  });
 } catch (error) {
  result.ratify.errors.push(`ratify phase failed: ${error instanceof Error ? error.message : String(error)}`);
 }

 try {
  const failed = await watchReleases({ journal, maps: retryMaps, reads: ctx.releases ?? githubReleaseReads(config) });
  for (const { map, error } of failed) walked.find((w) => w.map === map)?.errors.push(error);
 } catch (error) {
  for (const w of walked) w.errors.push(`release watch failed: ${error instanceof Error ? error.message : String(error)}`);
 }

 if (journal.listResumeQueue().length > 0) {
  try {
   await withClaimLock(journal, owned => processResumeQueue({ ...ctx, github: { getPr } },
    queueMaps(), lanesTakenThisTick, owned));
  } catch (error) {
   for (const w of walked) w.errors.push(`resume queue failed: ${error instanceof Error ? error.message : String(error)}`);
  }
 }

 if (jobsPending(journal)) {
  try {
   result.jobs = await withClaimLock(journal, () => jobPass({
    config, configPath: ctx.configPath, journal, cliEntry, endpointProbe: ctx.endpointProbe, endpointLookup: ctx.endpointLookup, takenLanes: lanesTakenThisTick,
    ...(ctx.spawnJob === undefined ? {} : { spawnJob: ctx.spawnJob }),
    ...(ctx.now === undefined ? {} : { now: ctx.now }),
   }));
  } catch (error) {
   result.jobs = { ...emptyJobPass(), errors: [`job pass failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
 }

 for (const { map, mapResult, token, botIdentity, graphToken, errors } of walked) {
  if (!mapResult.gated) {
   const readArgs = {
    journal,
    repo: map.repo,
    root: map.root,
    token: graphToken,
    policy: budgetPolicy(config),
    maxAgeMs: config.budget.frontierMaxAgeMin * 60_000,
    timeoutMs: GRAPH_CALL_TIMEOUT_MS,
    memo,
   };
   const claimsNothing = journal.isPaused() || (implementLane(map) === "headless" && journal.isMapDrained(mapKey(map)));
   let rootAuthor = cachedRootAuthor(journal, map.repo, map.root);
   const auditBeforeLock = async () => {
    const warm = await readFrontier({ ...readArgs, now: ctx.now?.() ?? new Date(), audit: "refresh" });
    if (warm.auditMs !== undefined) mapResult.auditMs = warm.auditMs;
    if (warm.auditNote !== undefined) errors.push(`build briefs: ${warm.auditNote}`);
    if (rootAuthor === undefined && needsRootAuthor(warm.frontier.frontier)) {
     rootAuthor = await readRootAuthor({ ...readArgs, now: ctx.now?.() ?? new Date() });
    }
   };
   const lockedReadReportsFailures = () => undefined;
   if (!claimsNothing) await auditBeforeLock().catch(lockedReadReportsFailures);
   try {
    await withClaimLock(journal, async (owned) => {
     if (journal.isPaused()) {
      mapResult.paused = true;
      mapResult.gated = true;
      mapResult.gateReason = "dead-man paused — claiming stopped; human resume-run required";
      return;
     }
     const drain = drainGate(
      { key: mapKey(map), lane: implementLane(map) },
      readDrains(journal, [map]),
     );
     if (drain !== null) mapResult.drained = drain.reason;
     if (drain?.scope === "map") {
      mapResult.gated = true;
      mapResult.gateReason = drain.reason;
      return;
     }
     const { frontier: fetched, briefs } = await readFrontier({ ...readArgs, now: ctx.now?.() ?? new Date(), audit: "never" });
     const frontierEntries = fetched.frontier;
     const classified = classifyFrontier(frontierEntries, map, registry, botIdentity, briefs, {
      principal: principalLoginForRepo(config, map.repo),
      rootAuthor,
     });
     if (!briefs.ok) errors.push(`build briefs unverified — build nodes held this tick: ${briefs.error}`);
     const vsaRefused = new Set<string>();
     const planning = map.planning ? await planningGate(map, journal, () => ctx.now?.() ?? new Date()) : null;
     const planOf = (nodes: typeof classified) => {
      const fresh = freshCandidates(nodes, map, journal.listWorkers(map.repo)).filter(n => !vsaRefused.has(n.id) && matchesPlacementBrief(n.body));
      if (planning) owned();
      return planTick(planning ? planning.order(walkableCandidates(fresh)) : fresh, {
       laneBusy: lanesTakenThisTick.has(implementLane(map)) || implementLaneBusy(journal, implementLane(map)),
       vetoed: (id) => journal.hasVeto(id, map.repo),
       implementDrained: drain?.scope === "lane",
      });
     };
     const gate = await gateProposeReads({
      plan: planOf(classified),
      replan: () => planOf(classified),
      room: config.workers.spawnCapPerDay - journal.spawnsToday(ctx.now?.() ?? new Date()),
      readsPerTick: config.ratify.readsPerTick,
      rebuild: (nodeIds) => rebuildVetoes({ journal, map, botIdentity, token, port: portFor(map.repo), nodeIds }),
     });
     errors.push(...gate.errors);
     owned();
     const plan = gate.plan;
     const candidates = [...plan.selected];
     const implementIds = new Set(plan.implement.map((n) => n.id));
     const laneOf = (id: string) => implementIds.has(id) ? "implement" : "research";
     const requeueAfterVsaRefusal = (nodeId: string): { heads: typeof classified; vetoErrors: string[] } => {
      vsaRefused.add(nodeId);
      const next = planOf(classified);
      return {
       heads: next.implement.filter((head) => !next.vetoed.includes(head)),
       vetoErrors: next.implement.filter((head) => next.vetoed.includes(head)).map((head) => `#${head.id} vetoed — not claimed`),
      };
     };

     for (let i = 0; i < candidates.length; i++) {
      const node = candidates[i];
      if (
       journal.spawnsToday(ctx.now?.() ?? new Date()) >=
       config.workers.spawnCapPerDay
      ) {
       mapResult.spawnCapExhausted = true;
       break;
      }
      const busy = hostBusy(ctx.hostLoad, busyLoadFor(config.workers, implementLane(map)));
      if (busy !== null) {
       mapResult.hostBusy = busy;
       break;
      }
      if (plan.vetoed.includes(node)) {
       errors.push(`#${node.id} vetoed — not claimed`);
       continue;
      }
      if (!gate.claimable(node)) continue;
      try {
       journal.assertWorkerRoot(node.id, map.repo, map.root);
      } catch (error) {
       errors.push(error instanceof Error ? error.message : String(error));
       continue;
      }
      const late = drainGate({ key: mapKey(map), lane: implementLane(map) }, readDrains(journal, [map]));
      if (late !== null && (late.scope === "map" || laneOf(node.id) === "implement")) {
       mapResult.drained = late.reason;
       if (late.scope === "map") break;
       continue;
      }

      let outcome: ClaimNodeOutcome;
      try {
       outcome = await claimNode({
        config, journal,
        map,
        node,
        lane: laneOf(node.id),
        botIdentity,
        token,
        cliEntry,
        configPath: ctx.configPath,
        announce: ctx.announce,
        claim: ctx.claim,
        spawnRunNode: ctx.spawnRunNode,
        endpointProbe: ctx.endpointProbe, endpointLookup: ctx.endpointLookup, nodeSelector: ctx.nodeSelector,
        now: ctx.now,
        owned,
        forge: portFor(map.repo),
       });
      } catch (error) {
       if (!(error instanceof GraphWriteError)) throw error;
       errors.push(`#${node.id} claim failed (${error.message}) — skipped`);
       continue;
      }
      if (outcome.messageId !== null) mapResult.announced.push(node.id);
      if (!outcome.claimed) {
       errors.push(outcome.error);
       if (outcome.refusedBy === "vsa" && laneOf(node.id) === "implement") {
        const { heads, vetoErrors } = requeueAfterVsaRefusal(node.id);
        errors.push(...vetoErrors);
        for (const head of heads) implementIds.add(head.id);
        candidates.splice(i + 1, 0, ...heads);
       }
       continue;
      }
      mapResult.claimed.push(node.id);
      if (laneOf(node.id) === "implement") lanesTakenThisTick.add(implementLane(map));
      if (planning) break;
     }
    });
   } catch (error) {
    if (error instanceof ClaimLockBusy) {
     errors.push(`${error.message} — no claims on this map this tick`);
    } else if (error instanceof BudgetDeferral) {
     mapResult.gated = true;
     mapResult.gateReason = error.message;
    } else {
     errors.push(error instanceof Error ? error.message : String(error));
    }
   }
  }

  mapResult.errors = errors;
 }

 result.intake = await intakePass({
  config,
  journal,
  registry,
  portFor: targetFor,
  memo,
  ...(ctx.now === undefined ? {} : { now: ctx.now }),
  ...(ctx.intakeClient === undefined ? {} : { clientFor: ctx.intakeClient }),
  ...(ctx.intakeClaude === undefined ? {} : { claude: ctx.intakeClaude }),
 });

 result.maps = maps;
 return result;
}
