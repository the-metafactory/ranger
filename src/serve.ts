import { dashboardWithPlacement, type PlacementCapture, type PlacementSnapshot } from "./serve-placement.ts";
import { withLiveWork, type LiveWorkFields } from "./serve-live-work.ts";
import { activeRecovery, nodeRecoveryScope } from "./recovery.ts";
import { decodeForgeKey, isGithubRepo, nodeKey } from "./forge-ref.ts";
import { changeRequestLabel, changeRequestUrl } from "./forge-text.ts";
import type { CiVerdict, ForgeReadPort } from "./forge.ts";
import { gitlabIssueEndpoint, gitlabLoginCiVerdict, GitLabReadPort, parseGitLabIssue } from "./gitlab.ts";
import { parseGlabResponse } from "./glab-transport.ts";
import { lastImplementMaps, mapKey, implementMapOrder, readDrains } from "./maps.ts";
import { SUSPICIOUS_REVIEW_ROUND } from "./review-round.ts";
/**
 * `ranger serve` (#37) — a local dashboard of the walk: the job a worker is on
 * now, the next node a tick would take, every node ranger can take on its own,
 * and the open grilling nodes, each with a button that opens the principal's
 * own interactive session on it.
 *
 * **Read-only.** Frontier data is scout's (`scout.ts`: the read-only token gate
 * and the read verbs), cached and refreshed in the background; the journal is
 * opened read-only on every request. Nothing here imports a graph write, and
 * `test/serve.test.ts` walks the import graph to keep it so.
 *
 * **The launch is the principal's session, not the machine account's.** This
 * process runs under `~/bin/ranger`, whose environment carries the machine
 * account's `GH_TOKEN`, the `RANGER_*` write and Discord tokens and an isolated
 * `GH_CONFIG_DIR`. The launcher's environment is an allowlist (`childEnv`), the
 * prompt carries a configured repo and a numeric id only, and the endpoint
 * refuses a foreign Host or Origin, a missing token, and any node that is not
 * a grilling on the cached frontier and still open and unclaimed when read
 * live. **What the allowlist proves is narrower than the session**: it is the
 * environment `rex` runs with, and `test/serve.test.ts` holds it. The
 * shell Rex then opens is started by the Rex server, and takes the
 * principal's login shell environment rather than this process's; that is
 * not tested here.
 *
 * **"Needs you" actions run outside this process (node #54).** The parked,
 * failed and needs-eye rows (`serve-parked.ts`) carry buttons, and each one
 * only spawns an existing CLI verb (`ranger resume-node`), `gh pr merge` with
 * no machine-account token or gh config in its environment (gh uses the login
 * stored under HOME; which account that is goes unchecked), on a GitLab map
 * `glab api` on the MR's merge endpoint the same way (node #132: glab uses the
 * principal's login, and the pipeline is re-read under it first), or
 * the Rex launch above. The process itself still writes nothing: the
 * journal stays read-only here and no graph write is imported. Each action is
 * guarded like the launch — Host, Origin, page token, a numeric id — and the
 * id must name a row the journal holds in the action's state when the request
 * is read.
 *
 * **Build now (node #58) is the principal's own CLI verb, run for them.** The
 * button spawns `~/bin/ranger build-now <id> --map <repo#root> --force` with
 * the same allowlisted environment (the wrapper injects the machine account's
 * credentials itself), for a node this dashboard reads as walkable on the
 * map's cached frontier at the moment of the request. Every graph write is
 * the verb's, in its own process: this module still imports none.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { resolve, sep } from "node:path";
import {
 expandHome,
 principalLoginForRepo,
 type RangerConfig,
 REPO_PATTERN,
 serveConfig,
 type WalkMode,
} from "./config.ts";
import { drainGate, freshCandidates, freshClaimRefusal, implementCandidates, planTick, walkableCandidates, type DrainState } from "./candidates.ts";
import { pidAlive as defaultPidAlive } from "./exec.ts";
import { Journal, vetoApplies, type LaneHolder, type ResumeQueueRow, type SubstrateSessionRow, type WorkerRow } from "./journal.ts";
import { ForeignMigrationError } from "./journal-guard.ts";
import { IMPLEMENT_LANES, implementLane, startsImplementSession, workerLane, type ImplementLane } from "./lanes.ts";
import { activeCooldown, cooldownScope, readGraphqlBudget } from "./budget.ts";
import { queueEntryGate, queueSpawnGate, quietHostGate, queueHold, type QueueHold } from "./resume-gates.ts";
import { busyLoadFor, realHostLoad, type HostLoad, type HostLoadReading } from "./host-load.ts";
import { cachedFrontier } from "./frontier-cache.ts";
import { cachedRootAuthor } from "./root-author.ts";
import { type FrontierEntry, graphFrontier, RateLimitError } from "./graph.ts";
import { runCmd } from "./exec.ts";
import { meteredGh } from "./github-usage.ts";
import { briefHoldReason, classify, classifyFrontier, type ClassifiedNode, loadProbeRegistry } from "./route.ts";
import { liveSession, substrateUsageViews, type SubstrateUsageView } from "./substrate-usage.ts";
import { resolveReadOnlyToken, assertReadOnlyToken, gatedEnv, gitlabApiRead, tokenBatch, type TokenBatch, type ResolvedToken } from "./token-gate.ts";
import { childEnv, rexArgv, sessionLabel, shellQuote, sessionCommand, sessionSubstrate } from "./launch.ts";
import type { SessionKind, SubstrateName } from "./store/schema.ts";
import {
 type ActionKind,
 type ActionDeps,
 type ActionRunner,
 type BehindBase,
 checkRunsFromPages,
 workflowRunsFromPages,
 ciState,
 needsYouEntries,
 awaitingMergeEntries,
 type NeedsYouEntry,
 type PrView,
 type QueuedResumeView,
 resumeQueueViews,
 runAction,
 uncheckedNeedsEye,
} from "./serve-parked.ts";
import { runDrainAction } from "./serve-drain.ts";
import { runApproveAction } from "./serve-approve.ts";
import { existingWorkerLog } from "./worker-log.ts";
import { isStaleOwner } from "./liveness.ts";

export { childEnv };

const ID_PATTERN = /^\d+$/;

/** A map the dashboard shows: a registered one, or a serve-only extra (#38). */
export interface ServeMap {
 planningEnabled?: true;
 /** `owner/name#root` — two maps may share a repo. */
 key: string;
 repo: string;
 root: number;
 walk: WalkMode;
 lane: ImplementLane;
 /** Shown here only: not walked, not in `ranger scout`'s report, no cards. */
 servedOnly: boolean;
 /** The principal's checkout, `~` expanded; unset means no session button. */
 localCheckout?: string;
 /** Why a configured `localCheckout` was refused (it is a machine-account clone). */
 checkoutRefused?: string;
 nodes?: string[];
 skip?: string[];
}

/**
 * The principal's checkout for a map, or the reason it is refused: a path
 * inside `state.canonicalRoot`, or the map's own `canonical`, is a machine-
 * account clone, and a session there would be the principal working in it.
 */
function checkoutFor(
 config: RangerConfig,
 repo: string,
 configured: string | undefined,
 canonical: string | undefined,
): Pick<ServeMap, "localCheckout" | "checkoutRefused"> {
 if (configured === undefined) return {};
 const path = resolve(expandHome(configured));
 const root = resolve(expandHome(config.state.canonicalRoot));
 const clone = resolve(expandHome(canonical ?? `${config.state.canonicalRoot}/${repo}`));
 if (path === root || path.startsWith(root + sep) || path === clone) {
  return {
   checkoutRefused: `localCheckout ${path} is a machine-account clone (state.canonicalRoot or canonical)`,
  };
 }
 return { localCheckout: path };
}

export function servedMaps(config: RangerConfig): ServeMap[] {
 const maps: ServeMap[] = config.maps.map((m) => ({
  key: mapKey(m),
  ...(m.planning ? { planningEnabled: true as const } : {}),
  repo: m.repo,
  root: m.root,
  walk: m.walk,
  lane: implementLane(m),
  servedOnly: false,
  ...checkoutFor(config, m.repo, m.localCheckout, m.canonical),
  nodes: m.nodes,
  skip: m.skip,
 }));
 for (const extra of serveConfig(config).extraMaps) {
  const key = mapKey(extra);
  if (maps.some((m) => m.key === key)) continue;
  maps.push({
   key,
   repo: extra.repo,
   root: extra.root,
   walk: "none",
   lane: "headless",
   servedOnly: true,
   ...checkoutFor(config, extra.repo, extra.localCheckout, undefined),
  });
 }
 return maps;
}

// ---- state ----

/** One map's frontier as the dashboard has it. */
export interface MapRead {
 ok: boolean;
 error?: string;
 /** Classified exactly as the walk classifies. */
 frontier: ClassifiedNode[];
 /** When it was read from GitHub. */
 readAt: string | null;
 /**
  * `ranger`: the frontier the tick cached in the journal (no GitHub call from
  * here). `serve`: a serve-only map this dashboard read itself, rarely.
  */
 source: "ranger" | "serve";
}

export interface StateInputs {
 maps: ServeMap[];
 lastImplementMaps?: Partial<Record<ImplementLane, string | null>>;
 /** Frontier reads by `ServeMap.key`. */
 reports: Map<string, MapRead>;
 /** Titles of in-flight nodes not on any frontier, by `repo#id`. */
 titles: Map<string, string>;
 workers: WorkerRow[];
 laneHolders: Record<ImplementLane, LaneHolder | null>;
 laneOccupancy?: Record<ImplementLane, LaneOccupancy>;
 paused: boolean;
 /** The drain switches (node #165); absent means none is set. */
 drains?: DrainState;
 spawnsToday: number;
 spawnCap: number;
 /** Is this node vetoed on this repo (node #240: vetoes are per repo)? */
 vetoed: (nodeId: string, repo: string) => boolean;
 pidAlive: (pid: number | null) => boolean;
 refreshing: boolean;
 refreshError: string | null;
 now: Date;
 /** Every substrate's limits and sessions, as the panel shows them (node #56). */
 substrates?: SubstrateUsageView[];
 openSessions?: SubstrateSessionRow[];
 /** Parked, failed and needs-eye rows (node #54). */
 needsYou?: NeedsYouEntry[];
 /** Awaiting-merge rows whose labels are not known yet, with the read's error. */
 needsYouUnchecked?: UncheckedRow[];
 /** Every awaiting-merge row, needs-eye or not: the Current job's "Merge now". */
 awaitingMerge?: NeedsYouEntry[];
 /** The journal's resume queue, every lane, FIFO (node #166); absent means empty. */
 resumeQueue?: ResumeQueueRow[];
 resumeHold?: (entry: ResumeQueueRow) => QueueHold | null;
 /** This host's load now: a queued resume waits while it is busy (node #297); absent never waits. */
 hostLoad?: HostLoadReading;
 /** `workers.busyLoad`: the load the host counts as busy at; absent means the core count. */
 busyLoad?: number;
 /** `workers.laneBusyLoad`: a lane's own busy load, ahead of `busyLoad` (node #312). */
 laneBusyLoad?: Partial<Record<ImplementLane, number>>;
}

export interface LaneOccupancy { workers: number; workerSlots: number; jobs: number; jobSlots: number }

/** One lane's queued resumes, FIFO, and what the next tick does with them. */
export interface LaneQueue {
 entries: QueuedResumeView[];
 /**
  * The entry the next tick reaches first; null when none is left to reach.
  * `starts`: the tick resumes it ahead of any frontier claim.
  */
 head: { repo: string; nodeId: string; starts: boolean; reason: string; holdsLane?: boolean } | null;
 /** Entries the next tick drops from the queue; they hold nothing behind them. */
 drops: { repo: string; nodeId: string; reason: string }[];
 /** Resumes queued for load that wait for a quiet host (node #297); they hold nothing behind them. */
 waits: { repo: string; nodeId: string; reason: string }[];
}

/** An awaiting-merge row that may need the principal's eye; its labels are unknown. */
export interface UncheckedRow {
 key: string;
 /** The last failed read of its labels; null while it is only unread. */
 error: string | null;
}

export interface CurrentJob extends LiveWorkFields {
 repo: string;
 /** The map the worker's node sits on. */
 root: number;
 nodeId: string;
 title: string | null;
 status: WorkerRow["status"];
 phase: WorkerRow["phase"];
 substrate: WorkerRow["substrate"];
 session: { kind: SessionKind; substrate: SubstrateName } | null;
 lane: string | null;
 resourceLane: ImplementLane | null;
 prNumber: number | null;
 /** "PR #N" on GitHub, "MR !N" on GitLab (node #132). */
 prLabel: string | null;
 reviewRound: number;
 suspicious: boolean;
 startedAt: string | null;
 pid: number | null;
 /** A claimed/running row whose process is gone: stale until `sweep` runs. */
 stale: boolean;
}

export interface NodeView {
 id: string;
 title: string;
 kind: string;
 url: string;
 lane?: "implement" | "research";
}

export interface NextJob {
 nodeId?: string;
 title?: string;
 url?: string;
 lane?: "implement" | "research";
 /** The node is next but waits for the implement lane to free. */
 waiting: boolean;
 reason: string;
}

export interface GrillingView extends NodeView {
 launchable: boolean;
 why?: string;
}

/** A frontier node escalated to the principal that is not a grilling: an approve task, a decision, a prototype. */
export interface DecisionView extends NodeView {
 autonomy: string;
 approvalVersion?: string;
 approvable?: boolean;
 /** Why ranger does not take it. */
 reason: string;
 /** A `propose` node is the principal's to work: "Start session" opens one, as on a grilling. */
 launchable: boolean;
 why?: string;
}

export interface DashboardMap {
 key: string;
 repo: string;
 root: number;
 walk: WalkMode;
 lane: ImplementLane;
 servedOnly: boolean;
 ok: boolean;
 error?: string;
 readAt: string | null;
 source: "ranger" | "serve";
 localCheckout?: string;
 next: NextJob;
 /**
  * The implement nodes behind `next`, in the order the walk takes them
  * (frontier order, one at a time per lane), vetoed ones left out. Other
  * maps on the same lane take turns with these.
  */
 queued: NodeView[];
 autonomous: NodeView[];
 grillings: GrillingView[];
 decisions: DecisionView[];
}

export interface DashboardState {
 liveWorkVersion?: 1;
 placement?: PlacementSnapshot;
 generatedAt: string;
 refreshing: boolean;
 refreshError: string | null;
 gates: {
  paused: boolean;
  /** The visual lane's drain (node #165), shown once at lane level. */
  visualDrained: boolean;
  /** Drained headless maps by key, shown on their maps. */
  drainedMaps: string[];
  spawnsToday: number;
  /** Null when no cap is set: JSON has no Infinity. */
  spawnCap: number | null;
  laneHolders: Record<ImplementLane, { repo: string; root: number; nodeId: string; status: string } | null>;
  laneOccupancy: Record<ImplementLane, LaneOccupancy>;
 };
 current: CurrentJob[];
 maps: DashboardMap[];
 substrates: SubstrateUsageView[];
 needsYou: NeedsYouEntry[];
 needsYouUnchecked: UncheckedRow[];
 awaitingMerge: NeedsYouEntry[];
 /** Queued resumes per lane (node #166). */
 resumeQueue: Record<ImplementLane, LaneQueue>;
}

const IN_FLIGHT = new Set<WorkerRow["status"]>(["claimed", "running", "awaiting-merge"]);

const laneOf = (n: ClassifiedNode): "implement" | "research" | undefined =>
 n.route.route === "implement" || n.route.route === "research"
  ? n.route.route
  : undefined;

/** Why a node waits on the principal, in a few words; null when ranger can take it. */
function escalation(n: ClassifiedNode): string | null {
 if (n.route.route === "provisioning") return "its probes are not provisioned on this host";
 if (n.route.route === "brief-not-ready") return briefHoldReason(n.route.missing);
 if (n.route.route !== "escalate-hitl") return null;
 if (n.route.reason === "untyped") return "its typed block is missing or broken";
 if (n.route.reason === "hitl-kind-as-auto") return `a ${n.kind} declared auto (map hygiene)`;
 return n.autonomy === "approve" ? "approve: yours to approve before work starts" : `propose: a ${n.kind} is yours to decide`;
}

const view = (n: ClassifiedNode): NodeView => ({
 id: n.id,
 title: n.title,
 kind: n.kind,
 url: n.url,
 lane: laneOf(n),
});

/**
 * What one tick has spent by the time it reaches a map: walk visits maps in
 * persisted rotation order, and an earlier map's claims take the implement lane and
 * count against the shared daily cap before a later map is planned.
 */
interface TickSoFar {
 /** `resumed`: the holder is a queued resume this tick starts, not a claim. */
 holders: Record<ImplementLane, { repo: string; nodeId: string; thisTick: boolean; resumed?: boolean; holdReason?: string } | null>;
 spawns: number;
}

/**
 * The walk's Pass 1c, as the dashboard reads it: each lane's queue head
 * starts before any map claims, taking the lane and one spawn, unless the
 * dead-man pause, a lane holder or the spent cap holds it. A drain does not:
 * it stops only fresh claims. Entries are visited in the journal's FIFO
 * order, so with one spawn left the earlier-queued head takes it. Which
 * entries drop, defer or wait behind is the walk's own `queueEntryGate`,
 * and what holds a head is its `queueSpawnGate`. The walk's forge checks
 * (a closed node, a merged PR) and its identity gate are past what the
 * dashboard reads, so a head it shows as starting may still drop or defer.
 */
function planQueueHeads(
 queue: ResumeQueueRow[],
 views: Record<ImplementLane, QueuedResumeView[]>,
 inputs: StateInputs,
 tick: TickSoFar,
): Record<ImplementLane, LaneQueue> {
 const out = Object.fromEntries(
  IMPLEMENT_LANES.map((lane): [ImplementLane, LaneQueue] => [lane, { entries: views[lane], head: null, drops: [], waits: [] }]),
 ) as Record<ImplementLane, LaneQueue>;
 for (const entry of queue) {
  const lane = out[entry.lane];
  const key = nodeKey(entry.repo, entry.root);
  const map = inputs.maps.find((m) => m.key === key && !m.servedOnly);
  const row = inputs.workers.find((w) => w.repo === entry.repo && w.nodeId === entry.nodeId) ?? null;
  const gate = queueEntryGate(entry, map, row, lane.head !== null);
  if (gate?.kind === "behind") continue;
  const at = { repo: entry.repo, nodeId: entry.nodeId };
  if (gate?.kind === "drop") {
   lane.drops.push({ ...at, reason: `the next tick drops it: ${gate.reason}` });
   continue;
  }
  const hold = gate === null ? inputs.resumeHold?.(entry) ?? null : null;
  if (hold !== null && !hold.keepsLane) {
   lane.waits.push({ ...at, reason: hold.reason });
   continue;
  }
  if (hold !== null) {
   const holdsLane = row !== null && startsImplementSession(row);
   lane.head = { ...at, starts: false, reason: hold.reason, holdsLane };
   if (holdsLane) {
    tick.holders[entry.lane] ??= { repo: key, nodeId: entry.nodeId, thisTick: true, holdReason: hold.reason };
   }
   continue;
  }
  const holder = tick.holders[entry.lane];
  const held =
   gate !== null ? `the tick holds it, and the lane's queue behind it: ${gate.reason}`
   : queueSpawnGate({ paused: inputs.paused, lane: entry.lane, holder, spawns: tick.spawns, cap: inputs.spawnCap });
  if (held !== null) {
   lane.head = { ...at, starts: false, reason: held };
   continue;
  }
  const busy = quietHostGate(inputs.hostLoad, busyLoadFor(inputs, entry.lane));
  if (busy !== null) {
   lane.waits.push({ ...at, reason: busy });
   continue;
  }
  tick.holders[entry.lane] = { repo: key, nodeId: entry.nodeId, thisTick: true, resumed: true };
  tick.spawns += 1;
  lane.head = { ...at, starts: true, reason: "the next tick starts this ahead of any frontier claim, unless its forge check (a closed node, a merged PR) or the identity gate stops it" };
 }
 return out;
}

function holderWaitReason(map: ServeMap, holder: NonNullable<TickSoFar["holders"][ImplementLane]>): string {
 if (holder.holdReason !== undefined) return `the ${map.lane} implement lane is held by queued resume #${holder.nodeId} (${holder.repo}): ${holder.holdReason}`;
 if (holder.resumed === true) return `waits for the ${map.lane} implement lane: this tick resumes queued #${holder.nodeId} (${holder.repo}) first`;
 if (holder.thisTick) return `waits for the ${map.lane} implement lane: this tick claims #${holder.nodeId} (${holder.repo}) first`;
 return `waits for the ${map.lane} implement lane, held by #${holder.nodeId} (${holder.repo})`;
}

function nextFor(
 map: ServeMap,
 report: MapRead | undefined,
 inputs: StateInputs,
 tick: TickSoFar,
): NextJob {
 const none = (reason: string): NextJob => ({ waiting: false, reason });
 if (map.servedOnly) return none("not walked by ranger yet: shown here only (#38)");
 if (report === undefined) return none("no frontier read yet");
 if (!report.ok) return none(`frontier unavailable: ${report.error ?? "unknown error"}`);
 if (map.walk === "none") return none("walk: none — registered, not walked");
 if (inputs.paused) return none("dead-man paused — claiming stopped until `ranger resume-run`");
 // The walk's drain gate (node #165), from the same helper.
 const drain = drainGate(map, inputs.drains ?? NO_DRAINS);
 if (drain?.scope === "map") return none(drain.reason);
 if (tick.spawns >= inputs.spawnCap) {
  return none(
   tick.spawns > inputs.spawnsToday
    ? `the daily spawn cap (${inputs.spawnCap}) is spent by earlier maps this tick`
    : `daily spawn cap reached (${inputs.spawnsToday}/${inputs.spawnCap})`,
  );
 }
 if (map.planningEnabled) return none("fresh claims depend on private planning evidence checked at walk time");
 // The tick's own plan (candidates.ts): the order and the veto rule walk uses.
 const holder = tick.holders[map.lane];
 const frontier = freshCandidates(report.frontier, map, inputs.workers);
 const plan = planTick(frontier, {
  laneBusy: holder !== null,
  vetoed: (id) => inputs.vetoed(id, map.repo),
  implementDrained: drain?.scope === "lane",
 });
 // What this map spends of the tick, for the maps after it.
 const claims = plan.take.slice(0, inputs.spawnCap - tick.spawns);
 tick.spawns += claims.length;
 const implementClaim = claims.find((n) => plan.implement.includes(n));
 if (implementClaim !== undefined) {
  tick.holders[map.lane] = { repo: map.key, nodeId: implementClaim.id, thisTick: true };
 }
 const first = claims[0];
 if (first !== undefined) {
  return {
   nodeId: first.id,
   title: first.title,
   url: first.url,
   lane: laneOf(first),
   waiting: false,
   reason: "the next tick claims this",
  };
 }
 if (holder !== null && plan.waiting !== null) {
  return {
   nodeId: plan.waiting.id,
   title: plan.waiting.title,
   url: plan.waiting.url,
   lane: "implement",
   waiting: true,
   reason: holderWaitReason(map, holder),
  };
 }
 const vetoed = plan.vetoed.map((n) => `#${n.id}`);
 if (vetoed.length > 0) {
  return none(`${vetoed.join(", ")} vetoed — the tick claims nothing else this pass`);
 }
 if (drain !== null && implementCandidates(frontier).length > 0) {
  return none(`no implement claim this tick — see the ${map.lane} lane`);
 }
 return none("nothing walkable on this map's frontier");
}

const NO_DRAINS: DrainState = { visual: false, maps: new Set() };

export function assembleState(inputs: StateInputs): DashboardState {
 const drains = inputs.drains ?? NO_DRAINS;
 const laneMaps = inputs.maps.filter((m) => !m.servedOnly).map((m) => ({ ...m, commands: {} }));
 const titleOf = (repo: string, id: string): string | null => {
  for (const map of inputs.maps) {
   if (map.repo !== repo) continue;
   const report = inputs.reports.get(map.key);
   const hit = report?.frontier.find((n) => n.id === id)?.title;
   if (hit !== undefined) return hit;
  }
  return inputs.titles.get(nodeKey(repo, id)) ?? null;
 };

 const openSession = ({ repo, nodeId, generation }: WorkerRow): CurrentJob["session"] => {
  const newest = (inputs.openSessions ?? [])
   .filter((row) => row.repo === repo && row.nodeId === nodeId && row.generation === generation && row.endedAt === null)
   .reduce<SubstrateSessionRow | null>((latest, row) => (latest === null || row.id > latest.id ? row : latest), null);
  return newest === null ? null : { kind: newest.kind, substrate: newest.substrate };
 };

 const current: CurrentJob[] = inputs.workers
  .filter((w) => IN_FLIGHT.has(w.status))
  .map((w) => ({
   repo: w.repo,
   root: w.root,
   nodeId: w.nodeId,
   title: titleOf(w.repo, w.nodeId),
   status: w.status,
   phase: w.phase,
   substrate: w.substrate,
   session: openSession(w),
   lane: w.lane,
   resourceLane: w.lane === "implement" ? workerLane(w, laneMaps) : null,
   prNumber: w.prNumber,
   prLabel: w.prNumber === null ? null : changeRequestLabel(w.repo, w.prNumber),
   reviewRound: w.reviewRound,
   suspicious: w.reviewRound > SUSPICIOUS_REVIEW_ROUND,
   startedAt: w.startedAt,
   pid: w.pid,
   stale: isStaleOwner(w, inputs.pidAlive),
  }));

 const tickHolder = (lane: ImplementLane) => {
  const holder = inputs.laneHolders[lane];
  if (holder === null) return null;
  // A job holder's map `ranger:job` is no forge repo: mapKey would throw.
  const repo = holder.job === undefined ? mapKey(holder) : `${holder.repo}#${holder.root}`;
  return { repo, nodeId: holder.nodeId, thisTick: false };
 };
 const tick: TickSoFar = {
  holders: { visual: tickHolder("visual"), headless: tickHolder("headless") },
  spawns: inputs.spawnsToday,
 };
 // Queued resumes start before any claim (walk Pass 1c, node #166).
 const queue = inputs.resumeQueue ?? [];
 const resumeQueue = planQueueHeads(queue, resumeQueueViews(queue, titleOf), inputs, tick);
 // Plan in the walk's rotation order; retain config order for display.
 const planned = new Map<string, NextJob>();
 for (const map of implementMapOrder(inputs.maps, inputs.lastImplementMaps ?? {}, m => m.lane)) {
  planned.set(map.key, nextFor(map, inputs.reports.get(map.key), inputs, tick));
 }
 const maps: DashboardMap[] = inputs.maps.map((map) => {
  const report = inputs.reports.get(map.key);
  const frontier = report?.ok ? report.frontier : [];
  const fresh = freshCandidates(frontier, map, inputs.workers);
  const walked = !map.servedOnly && map.walk !== "none";
  // A drain refuses this map's implement claims: none waits in its queue either.
  const drained = drainGate(map, drains) !== null;
  return {
   key: map.key,
   repo: map.repo,
   root: map.root,
   walk: map.walk,
   lane: map.lane,
   servedOnly: map.servedOnly,
   ok: report?.ok ?? false,
   error: report?.error,
   readAt: report?.readAt ?? null,
   source: report?.source ?? (map.servedOnly ? "serve" : "ranger"),
   localCheckout: map.localCheckout,
   next: planned.get(map.key)!,
   queued: walked && !drained
    ? implementCandidates(fresh)
       .filter((n) => n.id !== planned.get(map.key)!.nodeId && !inputs.vetoed(n.id, map.repo))
       .map(view)
    : [],
   autonomous: walked ? walkableCandidates(fresh).map(view) : [],
   grillings: frontier
    .filter((n) => n.kind === "grilling")
    .map((n) => ({
     ...view(n),
     launchable: map.localCheckout !== undefined,
     why:
      map.localCheckout !== undefined
       ? undefined
       : (map.checkoutRefused ?? `no localCheckout for ${map.repo} in ranger.yaml`),
    })),
   decisions: frontier.flatMap((n) => {
    const reason = n.kind === "grilling" ? null : escalation(n);
    if (reason === null) return [];
    const why =
     n.autonomy !== "propose"
      ? `${n.autonomy || "no autonomy"}: only a propose node or a grilling opens a session here`
      : map.localCheckout !== undefined
       ? undefined
       : (map.checkoutRefused ?? `no localCheckout for ${map.repo} in ranger.yaml`);
    return [{ ...view(n), autonomy: n.autonomy, reason, launchable: why === undefined, why,
     approvalVersion: n.approvalVersion,
     approvable: !map.servedOnly && map.walk === "full" && n.approvable === true,
    }];
   }),
  };
 });

 const holderView = (lane: ImplementLane) => {
  const holder = inputs.laneHolders[lane];
  return holder === null ? null : { repo: holder.repo, root: holder.root, nodeId: holder.nodeId, status: holder.status };
 };
 return {
  generatedAt: inputs.now.toISOString(),
  refreshing: inputs.refreshing,
  refreshError: inputs.refreshError,
  gates: {
   paused: inputs.paused,
   visualDrained: drains.visual,
   drainedMaps: inputs.maps.filter((m) => drainGate(m, drains)?.scope === "map").map((m) => m.key),
   spawnsToday: inputs.spawnsToday,
   spawnCap: Number.isFinite(inputs.spawnCap) ? inputs.spawnCap : null,
   laneHolders: { visual: holderView("visual"), headless: holderView("headless") },
   laneOccupancy: inputs.laneOccupancy ?? {
    visual: { workers: 0, workerSlots: 1, jobs: 0, jobSlots: 1 },
    headless: { workers: 0, workerSlots: 1, jobs: 0, jobSlots: 1 },
   },
  },
  current,
  maps,
  substrates: inputs.substrates ?? [],
  needsYou: inputs.needsYou ?? [],
  needsYouUnchecked: inputs.needsYouUnchecked ?? [],
  awaitingMerge: inputs.awaitingMerge ?? [],
  resumeQueue,
 };
}

// ---- the launch ----

export interface LaunchPlan {
 prompt: string;
 shellCommand: string;
 argv: string[];
}

/**
 * The command that opens a Rex session in the principal's checkout and
 * starts `claude` on one grilling node (the principal's terminal, 2026-10-03).
 * The prompt is built from the repo and the id only; no tracker text.
 */
export function launchPlan(args: {
 repo: string;
 root: number;
 nodeId: string;
 cwd: string;
 /** The node's kind; a grilling (the default) is worked with the grilling skill, anything else with orienteer. */
 kind?: string;
 substrate?: SubstrateName;
}): LaunchPlan {
 if (!REPO_PATTERN.test(args.repo)) throw new Error(`bad repo: ${args.repo}`);
 if (!ID_PATTERN.test(args.nodeId)) throw new Error(`bad node id: ${args.nodeId}`);
 if (!Number.isInteger(args.root) || args.root <= 0) throw new Error(`bad root: ${args.root}`);
 const kind = args.kind ?? "grilling";
 if (!/^[a-z-]+$/.test(kind)) throw new Error(`bad kind: ${kind}`);
 const prompt =
  kind === "grilling"
   ? `Grill node #${args.nodeId} with me, on map #${args.root} of ${args.repo}. ` +
     `Read it with \`soma graph node ${args.nodeId} --repo ${args.repo}\`, ` +
     `then work it with the grilling skill. ` +
     `Any build node you file when it closes follows the orienteer skill's ` +
     `\`references/build-brief.md\` (\`## Deliverable\`, \`## Acceptance criteria\`): ` +
     `ranger parks a build node without them.`
   : `Work node #${args.nodeId} with me, a ${kind} waiting on me on map #${args.root} of ${args.repo}. ` +
     `Read it with \`soma graph node ${args.nodeId} --repo ${args.repo}\`, ` +
     `then work it with the orienteer skill.`;
 const shellCommand = `cd ${shellQuote(args.cwd)} && ${sessionCommand(prompt, args.substrate)}`;
 return { prompt, shellCommand, argv: rexArgv(shellCommand, sessionLabel(args.repo, args.nodeId)) };
}

/** The token-injecting wrapper every scheduled ranger run goes through (node #11). */
export const RANGER_BIN = "~/bin/ranger";

/** The CLI the Build now button runs: `build-now --force`, nothing a principal can't type. */
export function buildNowArgv(args: {
 bin: string;
 key: string;
 nodeId: string;
 configPath: string;
}): string[] {
 if (!ID_PATTERN.test(args.nodeId)) throw new Error(`bad node id: ${args.nodeId}`);
 try { decodeForgeKey(args.key); }
 catch { throw new Error(`bad map: ${args.key}`); }
 return [args.bin, "build-now", args.nodeId, "--map", args.key, "--force", "--config", args.configPath];
}

export interface VerbRun {
 /** The verb's exit code; null while it still runs past the wait (it is never killed). */
 code: number | null;
 /** The last lines of stdout and stderr together. */
 tail: string;
}

const TAIL_LINES = 20;
/** The verb's own reads, announce, claim and lock wait are each bounded; past this the page stops waiting. */
const BUILD_NOW_WAIT_MS = 180_000;

/**
 * Run a ranger verb detached in its own process group and wait for its exit:
 * the verb returns once its run-node is spawned, and that worker (detached
 * again, stdio ignored) outlives both. A verb still running past the wait is
 * left to finish: killing it could land between its graph claim and its
 * `claimed` row. The answer then says it is still running, with no exit code,
 * and the page re-reads state.
 */
export function runVerb(argv: string[], env: Record<string, string>, waitMs = BUILD_NOW_WAIT_MS): Promise<VerbRun> {
 return new Promise((resolveRun) => {
  const [command, ...args] = argv;
  let out = "";
  let settled = false;
  const settle = (run: VerbRun) => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   resolveRun(run);
  };
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const take = (chunk: Buffer) => {
   out = (out + chunk.toString()).slice(-16_000);
  };
  // The pipes stay read after a timed-out answer, so the verb never blocks on a full one.
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const tail = () => out.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  const timer = setTimeout(() => {
   settle({
    code: null,
    tail: `${tail()}\n(still running after ${Math.round(waitMs / 1000)} s, pid ${child.pid ?? "?"}; not killed: \`ranger journal\` shows how it ends)`.trimStart(),
   });
  }, waitMs);
  child.on("error", (error) => {
   settle({ code: -1, tail: `could not start ${command}: ${error.message}` });
  });
  child.on("close", (code, signal) => {
   settle({ code: code ?? (signal === null ? -1 : 128), tail: tail() });
  });
 });
}

function spawnLaunch(argv: string[], env: Record<string, string>): void {
 const [command, ...args] = argv;
 const child = spawn(command, args, { env, stdio: "ignore", detached: true });
 // A failed spawn (ENOENT) is reported, never an unhandled crash of the server.
 child.on("error", (error) => {
  process.stderr.write(`ranger serve: launch failed: ${error.message}\n`);
 });
 child.unref();
}

// ---- HTTP ----

export interface HandlerContext {
 port: number;
 token: string;
 getState: (capture?: PlacementCapture) => DashboardState;
 onForeignMigration?: (error: ForeignMigrationError) => void;
 refresh: () => void;
 launch: (argv: string[], env: Record<string, string>) => void;
 /**
  * Read the node live before a launch: the frontier cache can be minutes
  * old. Resolves `null` when it is still an open, unclaimed grilling, or the
  * reason it is not.
  */
 verifyGrilling: (map: DashboardMap, nodeId: string, kind: string) => Promise<string | null>;
 /** Build now (node #58); unset refuses it. */
 buildNow?: {
  /** The `build-now --force` argv for a node; null when serve has no config path to run it with. */
  command: (map: DashboardMap, nodeId: string) => string[] | null;
  /** Run a verb and wait for its exit code and output tail. */
  runVerb: (argv: string[], env: Record<string, string>) => Promise<VerbRun>;
 };
 /** The "Needs you" actions (node #54); unset refuses them. */
 actions?: {
  run: ActionRunner;
  /** The environment the children are built from (default: this process's). */
  env?: Record<string, string | undefined>;
  /** `~/bin/ranger`, expanded. */
  rangerBin: string;
  /** The ranger.yaml serve was started with; `resume-node` gets the same one. */
  configPath?: string;
  readPr: (repo: string, pr: number) => Promise<PrView | null>;
  /** Every check run on a head, read under the merge's environment (see ActionDeps). */
  verifyChecks?: (repo: string, sha: string, env: Record<string, string>) => Promise<PrView["ci"] | null>;
  exists: (path: string) => boolean;
  /** Called after an action ran, to re-read what it changed. */
  after?: (entry: NeedsYouEntry) => void;
 } & Pick<ActionDeps, "workerLog" | "behindBase">;
}

const ACTION_PATHS: Record<string, ActionKind> = {
 "/api/resume": "resume",
 "/api/merge": "merge",
 "/api/session": "session",
 "/api/queue-resume": "queue-resume",
 "/api/cancel-resume": "cancel-resume",
};

const json = (status: number, body: unknown): Response =>
 new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
 });

const refuse = (status: number, error: string): Response => json(status, { error });

/** A POST body that parses to a JSON object; null for anything else (`null`, an array, a number, bad JSON). */
async function readObject(req: Request): Promise<Record<string, unknown> | null> {
 try {
  const body: unknown = await req.json();
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
 } catch {
  return null;
 }
}

function tokenMatches(given: string | null, token: string): boolean {
 if (given === null) return false;
 const a = Buffer.from(given);
 const b = Buffer.from(token);
 return a.length === b.length && timingSafeEqual(a, b);
}

/** What an action may name: a "Needs you" row, or any row awaiting a merge. */
function actionEntries(state: DashboardState): NeedsYouEntry[] {
 const out = [...state.needsYou];
 for (const e of state.awaitingMerge ?? []) {
  if (!out.some((n) => n.key === e.key && n.nodeId === e.nodeId)) out.push(e);
 }
 return out;
}

export function createHandler(ctx: HandlerContext): (req: Request) => Promise<Response> {
 const hosts = [`127.0.0.1:${ctx.port}`, `localhost:${ctx.port}`];
 const inFlight = new Set<string>();
 const origins = hosts.map((h) => `http://${h}`);
 const handle = async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  // DNS rebinding: a page on another name must not read or drive this server.
  const host = req.headers.get("host") ?? url.host;
  if (!hosts.includes(host)) return refuse(403, "host refused");

  if (req.method === "GET" && url.pathname === "/") {
   return new Response(renderPage(ctx.token), {
    headers: {
     "content-type": "text/html; charset=utf-8",
     "cache-control": "no-store",
     // No other page may frame this one and steer a click onto "Start session".
     "content-security-policy": "frame-ancestors 'none'",
     "x-frame-options": "DENY",
    },
   });
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
   return json(200, await dashboardWithPlacement(ctx.getState));
  }
  if (req.method !== "POST") return refuse(404, "not found");

  const origin = req.headers.get("origin");
  if (origin !== null && !origins.includes(origin)) return refuse(403, "origin refused");
  if (!tokenMatches(req.headers.get("x-ranger-token"), ctx.token)) {
   return refuse(403, "token refused");
  }

  if (url.pathname === "/api/refresh") {
   ctx.refresh();
   return json(202, { refreshing: true });
  }
  const action = ACTION_PATHS[url.pathname];
  if (url.pathname === "/api/approve") {
   if (ctx.actions === undefined) return refuse(501, "actions are not wired in this server");
   const body = await readObject(req);
   if (body === null) return refuse(400, "body is not a JSON object");
   const result = await runApproveAction(body, { maps: ctx.getState().maps, configPath: ctx.actions.configPath,
    rangerBin: ctx.actions.rangerBin, run: ctx.actions.run, env: ctx.actions.env ?? process.env, inFlight });
   if (result.status === 200 && body.dryRun !== true) ctx.refresh();
   return json(result.status, result.body);
  }
  if (action !== undefined) {
   if (ctx.actions === undefined) return refuse(501, "actions are not wired in this server");
   const body = await readObject(req);
   if (body === null) return refuse(400, "body is not a JSON object");
   const actions = ctx.actions;
   const state = ctx.getState();
   const result = await runAction(action, body, {
    entries: actionEntries(state),
    queue: IMPLEMENT_LANES.flatMap((lane) => state.resumeQueue?.[lane]?.entries ?? []),
    run: actions.run,
    env: actions.env ?? process.env,
    rangerBin: actions.rangerBin,
    configPath: actions.configPath,
    readPr: actions.readPr,
    verifyChecks: actions.verifyChecks,
    exists: actions.exists,
    workerLog: actions.workerLog,
    behindBase: actions.behindBase,
    inFlight,
   });
   if (result.entry !== undefined) actions.after?.(result.entry);
   return json(result.status, result.body);
  }
  if (url.pathname === "/api/drain") {
   if (ctx.actions === undefined) return refuse(501, "actions are not wired in this server");
   const body = await readObject(req);
   if (body === null) return refuse(400, "body is not a JSON object");
   const result = await runDrainAction(body, {
    maps: ctx.getState().maps,
    run: ctx.actions.run,
    env: ctx.actions.env ?? process.env,
    rangerBin: ctx.actions.rangerBin,
    configPath: ctx.actions.configPath,
    inFlight,
   });
   return json(result.status, result.body);
  }
  if (url.pathname !== "/api/grill" && url.pathname !== "/api/build-now") {
   return refuse(404, "not found");
  }

  const body: { key?: unknown; id?: unknown; dryRun?: unknown; substrate?: unknown } | null = await readObject(req);
  if (body === null) return refuse(400, "body is not a JSON object");
  if (typeof body.key !== "string" || typeof body.id !== "string") {
   return refuse(400, "key and id are required strings");
  }
  if (!ID_PATTERN.test(body.id)) return refuse(400, "id must be numeric");
  const state = ctx.getState();
  const map = state.maps.find((m) => m.key === body.key);
  if (map === undefined) return refuse(404, `no map ${body.key}`);
  if (url.pathname === "/api/build-now") {
   const held = state.needsYou.find(row => row.repo === map.repo && row.nodeId === body.id);
   const refusal = freshClaimRefusal(map, body.id, held ?? null);
   if (refusal !== null) return refuse(409, refusal);
   // `autonomous` is the walkable set of the frontier ranger cached, read
   // from the journal for this request; the verb re-reads and re-checks it.
   const node = map.autonomous.find((n) => n.id === body.id);
   if (node === undefined) {
    return refuse(404, `#${body.id} is not walkable on ${map.key}'s frontier`);
   }
   if (ctx.buildNow === undefined) return refuse(501, "build now is not wired in this server");
   const argv = ctx.buildNow.command(map, node.id);
   if (argv === null) return refuse(409, "serve was started without a config path to build with");
   if (body.dryRun === true) return json(200, { dryRun: true, argv });
   const run = await ctx.buildNow.runVerb(argv, childEnv(process.env));
   return json(200, { nodeId: node.id, exitCode: run.code, tail: run.tail });
  }
  const substrate = sessionSubstrate(body.substrate);
  if (substrate === null) return refuse(400, "substrate must be claude, codex, antigravity or pi");
  const grilling: (GrillingView | DecisionView) | undefined =
   map.grillings.find((g) => g.id === body.id) ?? map.decisions.find((d) => d.id === body.id);
  if (grilling === undefined) {
   return refuse(404, `#${body.id} is not an open grilling or decision on ${map.key}'s frontier`);
  }
  if (!grilling.launchable || map.localCheckout === undefined) {
   return refuse(409, grilling.why ?? "no checkout configured");
  }
  const stale = await ctx.verifyGrilling(map, grilling.id, grilling.kind);
  if (stale !== null) return refuse(409, stale);
  const plan = launchPlan({
   repo: map.repo,
   root: map.root,
   nodeId: grilling.id,
   cwd: map.localCheckout,
   kind: grilling.kind,
   substrate,
  });
  if (body.dryRun === true) return json(200, { dryRun: true, ...plan });
  ctx.launch(plan.argv, childEnv(process.env));
  return json(200, { launched: true, nodeId: grilling.id, cwd: map.localCheckout });
 };
 // A journal migrated by foreign code while serve runs (node #66): every
 // request answers with that refusal, which the page shows, not a bare 500.
 return async (req: Request): Promise<Response> => {
  try {
   return await handle(req);
  } catch (error) {
   if (error instanceof ForeignMigrationError) {
    ctx.onForeignMigration?.(error);
    return refuse(503, error.message);
   }
   throw error;
  }
 };
}

// ---- the page ----

export function renderPage(token: string): string {
 return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ranger-token" content="${token}">
<title>Ranger</title>
<style>
:root { --bg:#f7f7f5; --fg:#1d1d1b; --muted:#6b6b66; --card:#fff; --line:#e3e3de; --accent:#2f6fde; --warn:#b4561b; --ok:#2b7a3d; }
@media (prefers-color-scheme: dark) { :root { --bg:#151515; --fg:#e8e8e3; --muted:#9a9a93; --card:#1e1e1e; --line:#2e2e2b; --accent:#7aa7ff; --warn:#e2925a; --ok:#6cc17e; } }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
header { display:flex; flex-wrap:wrap; gap:12px; align-items:baseline; padding:16px 20px; border-bottom:1px solid var(--line); }
header h1 { margin:0; font-size:18px; }
header .meta { color:var(--muted); font-size:12px; }
header button { margin-left:auto; }
main { display:flex; flex-direction:column; gap:16px; padding:16px 20px; }
.cols { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:16px; align-items:start; }
@media (max-width:1200px) { .cols { grid-template-columns:repeat(2, minmax(0, 1fr)); } }
@media (max-width:640px) { .cols { grid-template-columns:minmax(0, 1fr); } }
section { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:12px 14px; min-width:0; }
section h2 { margin:0 0 8px; font-size:13px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
h3 { margin:12px 0 4px; font-size:13px; }
ul { list-style:none; margin:0; padding:0; }
li { padding:6px 0; border-top:1px solid var(--line); display:flex; flex-wrap:wrap; gap:4px 8px; align-items:baseline; }
li:first-child { border-top:0; }
li .t { flex:1 1 0; min-width:0; overflow-wrap:anywhere; }
li .tags { flex-basis:100%; display:flex; flex-wrap:wrap; gap:4px 6px; align-items:center; padding-left:2.6em; }
li pre { flex-basis:100%; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
.id { font-variant-numeric:tabular-nums; color:var(--muted); white-space:nowrap; }
.tag { font-size:11px; padding:1px 6px; border-radius:10px; border:1px solid var(--line); color:var(--muted); white-space:nowrap; max-width:100%; overflow:hidden; text-overflow:ellipsis; }
.stale { color:var(--warn); border-color:var(--warn); }
.empty, .why { color:var(--muted); font-size:12px; }
.reason { color:var(--muted); font-size:12px; display:block; }
button, select { font:inherit; font-size:12px; padding:3px 10px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--fg); cursor:pointer; white-space:nowrap; }
button:hover:not(:disabled) { border-color:var(--accent); color:var(--accent); }
button:disabled { opacity:.45; cursor:default; }
#msg { padding:0 20px; color:var(--ok); min-height:1em; font-size:12px; }
#msg.err { color:var(--warn); }
#out { margin:4px 20px 0; padding:8px 10px; font:12px/1.4 ui-monospace, Menlo, monospace; white-space:pre-wrap; overflow-wrap:anywhere; background:var(--card); border:1px solid var(--line); border-radius:6px; }
#out:empty { display:none; }
details.grp { border-top:1px solid var(--line); }
details.grp:first-of-type { border-top:0; }
details.grp > summary { cursor:pointer; padding:6px 0; display:flex; flex-wrap:wrap; gap:2px 8px; align-items:baseline; }
details.grp > summary .t { flex:1 1 10em; min-width:0; font-weight:600; font-size:13px; overflow-wrap:anywhere; }
details.grp > summary .why { flex-basis:100%; }
details.grp[open] > summary { padding-bottom:2px; }
details.grp details.grp > summary .t { font-weight:500; }
details.grp > :not(summary) { margin-left:14px; }
.count { font-size:11px; font-variant-numeric:tabular-nums; padding:0 7px; border-radius:10px; background:var(--line); color:var(--fg); }
.count.zero { background:transparent; color:var(--muted); }
#substrates ul { display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:12px; }
#substrates li { border-top:0; }
.card { border-top:1px solid var(--line); padding:8px 0; }
.card:first-child { border-top:0; }
.card .facts { color:var(--muted); font-size:12px; }
.card .acts { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:6px; }
.card label { font-size:12px; color:var(--muted); }
.card pre { margin:6px 0 0; padding:6px 8px; font-size:11px; white-space:pre-wrap; overflow-wrap:anywhere; border:1px solid var(--line); border-radius:6px; }
.card pre.err { color:var(--warn); border-color:var(--warn); }
.line { display:block; font-size:12px; }
.muted { opacity:.5; }
.warn { color:var(--warn); }
</style>
</head>
<body>
<header><h1>Ranger</h1><span class="meta" id="meta">loading…</span><button id="refresh" title="Re-reads only the maps this dashboard reads itself; ranger's maps come from its tick">Refresh</button></header>
<div id="msg"></div>
<pre id="out"></pre>
<main>
<section id="needs"><h2>Needs you</h2><div id="needsyou"></div></section>
<div class="cols">
<section><h2>Needs your decision</h2><div id="grill"></div></section>
<section><h2>Autonomous — ranger can take these</h2><div id="auto"></div></section>
<section><h2>Next in queue</h2><div id="next"></div></section>
<section><h2>Current job</h2><div id="current"></div></section>
</div>
<section><h2>Substrates</h2><div id="substrates"></div></section>
</main>
<script>
const TOKEN = document.querySelector('meta[name="ranger-token"]').content;
const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (k === "class") n.className = v; else if (k === "text") n.textContent = v; else n[k] = v; } for (const c of kids) if (c) n.append(c); return n; };
const link = (url, text) => el("a", { href: url, target: "_blank", rel: "noopener", text });
const empty = (text) => el("p", { class: "empty", text });
const ago = (iso) => { if (!iso) return "never"; const s = Math.round((Date.now() - Date.parse(iso)) / 1000); const m = Math.round(s / 60); return s < 90 ? s + " s ago" : m < 90 ? m + " min ago" : m < 2880 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago"; };
// The page token rotates when serve restarts: a refused one means this page is stale.
const REFUSED = "token refused";
const RELOAD = "the dashboard restarted and this page's token is stale: reload the page";
function say(text, err) { const m = document.getElementById("msg"); m.textContent = text; m.className = err ? "err" : ""; }
async function post(path, body) { const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-ranger-token": TOKEN }, body: JSON.stringify(body || {}) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error === REFUSED ? RELOAD : (j.error || r.statusText)); return j; }
const unavailable = (m, none) => empty(m.ok ? none : "Frontier unavailable: " + (m.error || "not read yet"));
// Each map is a collapsed group showing its node count; which ones are open survives the 15 s re-render.
const OPEN_KEY = "ranger.open";
const opened = new Set();
try { for (const k of JSON.parse(localStorage.getItem(OPEN_KEY) || "[]")) opened.add(k); } catch {}
function group(id, title, count, meta, ...kids) {
 const d = el("details", { class: "grp", open: opened.has(id) });
 d.ontoggle = () => { if (d.open) opened.add(id); else opened.delete(id); try { localStorage.setItem(OPEN_KEY, JSON.stringify([...opened])); } catch {} };
 d.append(el("summary", {}, el("span", { class: "t", text: title }), el("span", { class: count === 0 ? "count zero" : "count", text: String(count) }), meta ? el("span", { class: "why", text: meta }) : null), ...kids);
 return d;
}
const mapTitle = (m, extra) => "map #" + m.root + (extra || "");
const mapMeta = (m) => "read " + ago(m.readAt) + (m.source === "ranger" ? " by ranger" : " by this dashboard");
const mapCount = (m, n) => m.ok ? n : "?";
// Two stages: a repo group holding one group per map. The repo count sums its maps; "?" when any map is unread.
function byRepo(prefix, items, repoOf, mapGroup) {
 const out = [];
 for (const repo of [...new Set(items.map(repoOf))]) {
  const groups = items.filter((i) => repoOf(i) === repo).map(mapGroup);
  const counts = groups.map((g) => g.count);
  const total = counts.includes("?") ? "?" : counts.reduce((a, b) => a + b, 0);
  out.push(group(prefix + "/" + repo, repo, total, "", ...groups.map((g) => g.el)));
 }
 return out;
}
const mapGroup = (id, m, extra, count, meta, body) => ({ count, el: group(id + "/" + m.key, mapTitle(m, extra), count, meta, body) });
function renderMeta(s) {
 const g = s.gates;
 document.getElementById("meta").textContent = "maps read by ranger's tick, shown from its cache" + (s.refreshing ? " · dashboard reading…" : "") + (s.refreshError ? " · dashboard read: " + s.refreshError : "") + " · spawns today " + g.spawnsToday + (g.spawnCap === null ? "" : "/" + g.spawnCap) + (g.paused ? " · DEAD-MAN PAUSED" : "");
}
const tag = (text, cls) => el("span", { class: "tag" + (cls ? " " + cls : ""), text, title: text });
const tags = (...kids) => el("div", { class: "tags" }, ...kids);
// When the job started and how long it has run; the page re-renders every 15 s.
function jobTime(iso) {
 if (!iso) return "start not recorded";
 const start = new Date(iso);
 const today = start.toDateString() === new Date().toDateString();
 const clock = start.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
 const min = Math.max(0, Math.floor((Date.now() - start.getTime()) / 60000));
 const so = min < 60 ? min + " min" : min < 1440 ? Math.floor(min / 60) + " h " + (min % 60) + " min" : Math.floor(min / 1440) + " d " + Math.floor((min % 1440) / 60) + " h";
 return "started " + (today ? clock : start.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + clock) + " · " + so + " so far";
}
// One pill per fact, each once: status and phase are often the same word.
function jobTags(j) {
 if (j.stale) return [tag("stale: process gone", "stale")];
 const name = (sub) => ({ claude: "Claude", codex: "Codex", antigravity: "Antigravity", pi: "Pi" }[sub] || "unknown");
 const doing = { worker: "build", "fix-pass": "fix pass", review: "review" };
 const running = j.session ? (doing[j.session.kind] || j.session.kind) + " on " + name(j.session.substrate) : "substrate: " + name(j.substrate);
 const parts = [j.resourceLane || j.lane, j.status, j.phase, running, j.prLabel || "", j.reviewRound && !j.suspicious ? "round " + j.reviewRound : ""];
 const pills = [...new Set(parts.filter(Boolean))].map((p) => tag(p));
 return j.suspicious ? [...pills, tag("round " + j.reviewRound + ": suspicious", "stale")] : pills;
}
function renderCurrent(s) {
 const box = document.getElementById("current"); box.replaceChildren();
 if (s.current.length === 0) { box.append(empty("No worker is running.")); return; }
 const maps = [...new Map(s.current.map((j) => [j.repo + "#" + j.root, { repo: j.repo, root: j.root }])).values()];
 box.append(...byRepo("current", maps, (m) => m.repo, (m) => {
  const jobs = s.current.filter((j) => j.repo === m.repo && j.root === m.root);
  return { count: jobs.length, el: group("current/" + m.repo + "#" + m.root, "map #" + m.root, jobs.length, "", el("ul", {}, ...jobs.map((j) => {
   const waiting = j.status === "awaiting-merge" ? (s.awaitingMerge || []).find((e) => e.repo === j.repo && e.nodeId === j.nodeId) : undefined;
   const last = waiting ? results.get(waiting.key + "/" + waiting.nodeId) : undefined;
   return el("li", {}, el("span", { class: "id", text: "#" + j.nodeId }), el("span", { class: "t" }, document.createTextNode(j.title || "(title not in the frontier read)"), el("span", { class: "reason", text: jobTime(j.startedAt) })),
    tags(...jobTags(j), waiting ? mergeButton(waiting, "Merge now") : null, waiting && waiting.pr ? link(waiting.pr.url, openText(waiting)) : null),
    last ? el("pre", { class: last.err ? "err" : "", text: last.text }) : null);
  }))) };
 }));
}
const ordinal = (k) => k + (k % 10 === 1 && k % 100 !== 11 ? "st" : k % 10 === 2 && k % 100 !== 12 ? "nd" : k % 10 === 3 && k % 100 !== 13 ? "rd" : "th");
function renderNext(s) {
 const box = document.getElementById("next"); box.replaceChildren();
 for (const lane of ["visual", "headless"]) {
  const holder = s.gates.laneHolders[lane];
  const heldResume = s.resumeQueue[lane].head;
  const held = holder ? "held by #" + holder.nodeId + " (" + holder.repo + "#" + holder.root + ")"
   : heldResume && heldResume.holdsLane ? "held by queued resume #" + heldResume.nodeId + " (" + heldResume.repo + "): " + heldResume.reason : "free";
  const drained = lane === "visual" && s.gates.visualDrained ? " · DRAINED: no new implement claims on any visual map (ranger drain --lane visual --off)" : "";
  const occ = s.gates.laneOccupancy[lane];
  box.append(el("h3", { text: lane + " lane · " + held + " · workers " + occ.workers + "/" + occ.workerSlots + " · jobs " + occ.jobs + "/" + occ.jobSlots + drained }));
  // The visual lane drains as one switch; a visual map has no drain of its own.
  if (lane === "visual") box.append(el("div", { class: "acts" }, drainButton(s.gates.visualDrained, { lane: "visual" }, "the visual lane: no new implement claims on any visual map")));
  const q = laneQueue(s, lane);
  if (q) box.append(q);
  box.append(...byRepo("next/" + lane, s.maps.filter((m) => m.lane === lane), (m) => m.repo, (m) => {
   const n = m.next;
   const queued = m.queued || [];
   const head = n.nodeId
    ? el("li", {}, el("span", { class: "id", text: "#" + n.nodeId }), el("span", { class: "t" }, link(n.url, n.title), el("span", { class: "reason", text: (n.lane ? n.lane + " lane · " : "") + n.reason })), tags(tag("next"), buildButton(s, m, { id: n.nodeId, title: n.title, lane: n.lane })))
    : null;
   const rest = queued.map((q, i) => el("li", {}, el("span", { class: "id", text: "#" + q.id }), el("span", { class: "t" }, link(q.url, q.title), el("span", { class: "reason", text: "then, " + ordinal(i + (n.nodeId ? 2 : 1)) + " in this map's queue" })), tags(tag(q.lane + " · " + q.kind), buildButton(s, m, q))));
   // With no head (cap spent, paused, vetoed), say why before the queue that waits.
   const mapDrained = (s.gates.drainedMaps || []).includes(m.key);
   const drain = m.lane === "headless" && !m.servedOnly ? el("div", { class: "acts" }, drainButton(mapDrained, { key: m.key }, m.key + ": no new claims on this map")) : null;
   const body = el("div", {}, drain, head ? null : empty(n.reason), head || rest.length > 0 ? el("ul", {}, head, ...rest) : null);
   return mapGroup("next/" + lane, m, mapDrained ? " · DRAINED" : "", (n.nodeId ? 1 : 0) + queued.length, mapMeta(m), body);
  }));
 }
}
// A verb's exit for the status line, pointing at where its detail shows.
// A null code is a verb that timed out or never started: it may have applied.
function outcome(label, r, where) {
 return label + (r.ok ? " ran." : r.code === null ? " did not finish (timed out or could not start): it may have applied, so check once the page reloads." : " failed (exit " + r.code + "): see " + where + ".");
}
// A verb run for the page (drain): its exit and stderr, shown on failure.
async function pageVerb(path, body, label) {
 document.getElementById("out").textContent = "";
 try {
  const r = await post(path, body);
  say(outcome(label, r, "its error below"), !r.ok);
  if (!r.ok) document.getElementById("out").textContent = r.stderr || "";
 } catch (e) { say(label + " refused: " + e.message, true); }
 load(); setTimeout(load, 3000);
}
function drainButton(drained, body, what) {
 const cmd = "ranger drain " + (body.lane ? "--lane visual" : "--map " + body.key) + (drained ? " --off" : "");
 return actionButton(drained ? "Undrain" : "Drain", cmd, true, async () => {
  if (!confirm((drained ? "Lift the drain on " : "Drain ") + what + "?\\n\\nRuns " + cmd + ". Sweeps, the merge desk, queued resumes and jobs keep running either way.")) return;
  await pageVerb("/api/drain", Object.assign({}, body, { off: drained }), cmd);
 });
}
function cancelButton(n) {
 return actionButton("Cancel", "ranger resume-node " + n.nodeId + " --map " + n.key + " --cancel", true, async () => {
  if (!confirm("Cancel the queued resume of #" + n.nodeId + " (" + n.key + ")?")) return;
  await act("cancel-resume", n, {});
 });
}
// The lane's queued resumes, FIFO: the head starts before any frontier claim.
function laneQueue(s, lane) {
 const q = s.resumeQueue && s.resumeQueue[lane];
 if (!q || q.entries.length === 0) return null;
 return el("div", {}, el("span", { class: "reason", text: "Queued resumes, first in first out, ahead of any frontier claim:" }),
  el("ul", {}, ...q.entries.map((e, i) => {
   const head = q.head && q.head.repo === e.repo && q.head.nodeId === e.nodeId ? q.head : null;
   const drop = (q.drops || []).find((d) => d.repo === e.repo && d.nodeId === e.nodeId);
   const wait = (q.waits || []).find((d) => d.repo === e.repo && d.nodeId === e.nodeId);
   const note = head ? head.reason : drop ? drop.reason : wait ? wait.reason : "";
   const facts = ordinal(e.position) + " in the " + lane + " resume queue · " + e.key + " · queued " + ago(e.queuedAt) + (e.failedStarts ? " · " + e.failedStarts + " failed start(s)" : "") + (note ? " · " + note : "");
   // A queued node may have no Needs-you card, so its last cancel shows here.
   const last = results.get(e.key + "/" + e.nodeId);
   return el("li", {}, el("span", { class: "id", text: "#" + e.nodeId }), el("span", { class: "t" }, link(e.url, e.title || "(title not in the frontier read)"), el("span", { class: "reason", text: facts })),
    tags(tag(head && head.starts ? "next" : "queued"), cancelButton(e)),
    last ? el("pre", { class: last.err ? "err" : "", text: last.text }) : null);
  })));
}
// build-now's exit codes: 0 started, 3 claimed with no run-node (BUILD_NOW_NOT_STARTED), null still running.
function buildOutcome(id, code) {
 if (code === null) return "build-now #" + id + " is still running — the page shows how it ends.";
 if (code === 0) return "build-now #" + id + " exited 0 — started.";
 if (code === 3) return "build-now #" + id + " exited 3 — claimed, but no worker started.";
 return "build-now #" + id + " exited " + code + " — refused or failed.";
}
function buildButton(s, m, n) {
 const b = el("button", { text: "Build now", title: "ranger build-now " + n.id + " --map " + m.key + " --force" });
 b.onclick = async () => {
  const holder = n.lane === "implement" ? s.gates.laneHolders[m.lane] : null;
  const beside = holder ? "\\n\\nBuilds beside #" + holder.nodeId + " (" + holder.repo + "#" + holder.root + ", " + holder.status + "), which holds the " + m.lane + " lane." : "";
  if (!confirm("Build #" + n.id + " — " + n.title + " now?\\n\\nClaims it under the machine account and starts its worker (ranger build-now --force)." + beside)) return;
  b.disabled = true;
  say("Building #" + n.id + "…");
  document.getElementById("out").textContent = "";
  try {
   const r = await post("/api/build-now", { key: m.key, id: n.id });
   say(buildOutcome(n.id, r.exitCode), r.exitCode !== 0);
   document.getElementById("out").textContent = r.tail;
  } catch (e) { say("Could not build #" + n.id + ": " + e.message, true); }
  finally { b.disabled = false; load(); }
 };
 return b;
}
function renderAuto(s) {
 const box = document.getElementById("auto"); box.replaceChildren();
 box.append(...byRepo("auto", s.maps.filter((m) => !m.servedOnly), (m) => m.repo, (m) => {
  const body = m.autonomous.length === 0 ? unavailable(m, "None.")
   : el("ul", {}, ...m.autonomous.map((n) => el("li", {}, el("span", { class: "id", text: "#" + n.id }), el("span", { class: "t" }, link(n.url, n.title)), tags(tag(n.lane + " · " + n.kind), buildButton(s, m, n)))));
  return mapGroup("auto", m, "", mapCount(m, m.autonomous.length), "walk: " + m.walk + " · " + mapMeta(m), body);
 }));
}
function grillButton(m, g) {
 return sessionControls(m.key + "/" + g.id, "Start session", g.launchable, g.why || "Open a Rex session in " + m.localCheckout, async (substrate) => {
  try { await post("/api/grill", { key: m.key, id: g.id, substrate }); say("Opened a " + substrate + " session on #" + g.id + " in Rex."); }
  catch (e) { say("Could not start #" + g.id + ": " + e.message, true); }
 });
}
const approvedNodes = new Map();
function renderGrill(s) {
 const box = document.getElementById("grill"); box.replaceChildren();
 box.append(...byRepo("grill", s.maps, (m) => m.repo, (m) => {
  const decisions = (m.decisions || []).filter((d) => approvedNodes.get(m.key + "/" + d.id) !== d.approvalVersion || !d.approvalVersion);
  const n = m.grillings.length + decisions.length;
  const body = n === 0 ? unavailable(m, "None open.")
   : el("ul", {},
    ...m.grillings.map((g) => el("li", {}, el("span", { class: "id", text: "#" + g.id }), el("span", { class: "t" }, link(g.url, g.title)), tags(tag("grilling"), grillButton(m, g)))),
    ...decisions.map((d) => el("li", {}, el("span", { class: "id", text: "#" + d.id }), el("span", { class: "t" }, link(d.url, d.title), el("span", { class: "reason", text: d.reason })), tags(tag((d.kind || "no kind") + " · " + (d.autonomy || "no autonomy")), d.approvable ? approveButton(m, d) : null, d.autonomy === "propose" ? grillButton(m, d) : null))));
  return mapGroup("grill", m, m.servedOnly ? " (shown only)" : "", mapCount(m, n), mapMeta(m), body);
 }));
}
function approveButton(m, d) {
 return actionButton("Approve", "Allow Ranger to work on #" + d.id + " through its normal review and merge gates", true, async () => {
  if (!confirm("Approve #" + d.id + " for Ranger to work on?\\n\\n" + d.title + "\\n\\nDependencies, checks and review gates still apply.")) return;
  try {
   const r = await post("/api/approve", { key: m.key, id: d.id, version: d.approvalVersion });
   if (r.ok) approvedNodes.set(m.key + "/" + d.id, d.approvalVersion);
   say(r.ok ? "Approved #" + d.id + ". Ranger can pick it up on its next tick." : "Approval failed: " + (r.stderr || "check the node and try again"), !r.ok);
  } catch (e) { say("Approval refused: " + e.message, true); }
  load();
 });
}
const short = (sha) => (sha || "").slice(0, 8);
function prLifecycle(v) {
 if (v.merged) return "merged";
 if (v.state === "closed") return "closed";
 return v.draft ? "draft" : "ready";
}
function prFacts(pr) {
 const v = pr.view;
 const parts = [pr.label];
 // A GitLab MR shows its merge state: anything but mergeable offers no tap.
 if (v) parts.push(prLifecycle(v), ...(v.mergeState ? ["merge state " + v.mergeState + (v.mergeDetail ? " (" + v.mergeDetail + ")" : "")] : []), "head " + short(v.headSha), ...(v.ci === "not-read" ? [] : [(v.mergeState ? "pipeline " : "CI ") + v.ci + (v.ciSource === "actions" ? " (Actions only)" : "")]));
 if (pr.error) parts.push(v ? "stale, read " + ago(v.readAt) + "; the last refresh failed: " + pr.error : "the read failed: " + pr.error);
 else if (!v) parts.push("not read yet");
 return parts.join(" · ");
}
function needsFacts(n) {
 const facts = [n.repo + " · map #" + n.root, n.status, "ended " + ago(n.endedAt)];
 if (n.pr) facts.push(prFacts(n.pr));
 if (n.sage) facts.push("sage round " + n.sage.round + (n.sageOnHead === false ? " (an earlier head, " + short(n.sage.sha) + "; the current head is unreviewed)" : "") + ": " + n.sage.blockers + " blocker(s), " + n.sage.majors + " major(s)");
 if (n.probe) facts.push("probes " + (n.probe.passed ? "passed" : "FAILED") + " at " + short(n.probe.sha));
 return facts.join(" · ");
}
function actionButton(text, title, enabled, run) {
 const b = el("button", { text, title, disabled: !enabled });
 b.onclick = async () => { b.disabled = true; try { await run(); } finally { setTimeout(() => (b.disabled = !enabled), 3000); } };
 return b;
}
function sessionControls(id, text, enabled, title, run) {
 const labels = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", pi: "Pi" };
 const key = "ranger.session-substrate/" + id;
 let selected = "claude";
 try { const saved = localStorage.getItem(key); if (Object.hasOwn(labels, saved)) selected = saved; } catch {}
 const select = el("select", { ariaLabel: "Session substrate", disabled: !enabled }, ...Object.entries(labels).map(([value, label]) => el("option", { value, text: label })));
 select.value = selected;
 const button = actionButton(text + " · " + labels[selected], title, enabled, () => run(select.value));
 select.onchange = () => {
  button.textContent = text + " · " + labels[select.value];
  try { localStorage.setItem(key, select.value); } catch {}
 };
 return el("span", { class: "acts" }, select, button);
}
// The last result per card survives the re-render that follows every action.
const results = new Map();
const forced = new Set();
async function act(kind, n, extra) {
 const id = n.key + "/" + n.nodeId;
 try {
  const r = await post("/api/" + kind, Object.assign({ key: n.key, id: n.nodeId }, extra));
  const close = r.close ? "\\nclose (merge desk): exit " + (r.close.code === null ? "none" : r.close.code) + (r.close.stderr ? "\\n" + r.close.stderr : "") : "";
  results.set(id, { err: !r.ok || (r.close && !r.close.ok), text: kind + " #" + n.nodeId + ": exit " + (r.code === null ? "none" : r.code) + (r.stderr ? "\\n" + r.stderr : "") + close });
  const label = kind + " #" + n.nodeId;
  say(!r.ok || !r.close ? outcome(label, r, "its card") : label + (r.close.ok ? " ran; the merge desk started its close." : " ran, but the merge desk failed: see its card."), !r.ok || (r.close && !r.close.ok));
 } catch (e) { results.set(id, { err: true, text: kind + " #" + n.nodeId + " refused: " + e.message }); say(e.message, true); }
 load(); setTimeout(load, 3000);
}
// GitHub cards keep "Merge" and "Open PR"; a GitLab card names its MR (node #132).
const openText = (n) => n.forge === "gitlab" ? "Open " + n.pr.label : "Open PR";
function mrMergeButton(n) {
 const merge = n.actions.merge;
 const gated = n.status === "awaiting-merge";
 return actionButton("Merge " + n.pr.label, merge.offered ? "glab api PUT the MR's merge, squash, pinned to " + short(merge.headSha) + ", under your glab login (machine-account tokens and GLAB_CONFIG_DIR stripped; the account is not checked); the pipeline is re-read under that login first and must be green; then the map's merge desk" + (gated ? "; refused unless the merge desk's gate (pipeline, sage review, probes at the head) passes" : "") : merge.why, merge.offered, async () => {
  if (!confirm("Squash-merge " + n.pr.label + " on " + n.repo + " at head " + merge.headSha + "?\\n\\n" + (gated ? "The merge desk's gate is checked first (pipeline, merge state, sage review and probes at this head); the merge is refused unless it passes. " : "This is an override: only the pipeline and the merge state are checked, not the review or probes. ") + "It runs under your glab login: the machine account's GitLab tokens and GLAB_CONFIG_DIR are stripped, but the account itself is not checked. The pipeline at this head is re-read under that login first, and the merge is refused unless it is green. " + (n.status === "failed" ? "The merge desk watches only parked and awaiting-merge rows, so Resume it afterwards to run the close." : "Then the map's merge desk runs at once and starts the close; check that the node closed (a failed spawn or a refused close leaves it open)."))) return;
  await act("merge", n, { sha: merge.headSha });
 });
}
function mergeButton(n, text) {
 if (n.forge === "gitlab" && n.pr) return mrMergeButton(n);
 const merge = n.actions.merge;
 return actionButton(text, merge.offered ? "gh pr merge --squash, pinned to " + short(merge.headSha) + ", under gh's configured login (machine-account tokens stripped; the account is not checked), then the map's merge desk" + (n.status === "awaiting-merge" ? "; refused unless the merge desk's gate (CI, sage review, probes at the head) passes" : "") : merge.why, merge.offered, async () => {
  if (!confirm("Squash-merge PR #" + n.pr.number + " on " + n.repo + " at head " + merge.headSha + "?\\n\\n" + (n.status === "awaiting-merge" ? "The merge desk's gate is checked first (CI, mergeable, base, sage review and probes at this head); the merge is refused unless it passes. " : "This is an override: only CI and mergeability are checked, not the review or probes. ") + "It runs under gh's configured login: the machine account's GH_TOKEN, GITHUB_TOKEN and GH_CONFIG_DIR are stripped, but the account itself is not checked. " + (n.status === "failed" ? "The merge desk watches only parked and awaiting-merge rows, so Resume it afterwards to run the close." : "Then the map's merge desk runs at once and starts the close; check that the node closed (a failed spawn or a refused close leaves it open)."))) return;
  await act("merge", n, { sha: merge.headSha });
 });
}
function needsCard(n) {
 const id = n.key + "/" + n.nodeId;
 const force = el("input", { type: "checkbox", checked: forced.has(id) });
 force.onchange = () => { if (force.checked) forced.add(id); else forced.delete(id); };
 const acts = el("div", { class: "acts" });
 if (n.actions.resume) {
  acts.append(actionButton("Resume", "ranger resume-node " + n.nodeId + " --map " + n.key, true, () => act("resume", n, { force: force.checked })));
  acts.append(el("label", {}, force, document.createTextNode(" run beside the lane holder")));
 }
 if (n.queued) acts.append(tag(ordinal(n.queued.position) + " in the " + n.queued.lane + " resume queue"));
 if (n.actions.cancelResume) acts.append(cancelButton(n));
 else if (n.actions.resume) {
  const qr = n.actions.queueResume;
  acts.append(actionButton("Queue resume", qr.offered ? "ranger resume-node " + n.nodeId + " --map " + n.key + " --when-free" : qr.why, qr.offered, () => act("queue-resume", n, {})));
 }
 acts.append(mergeButton(n, "Merge"));
 const session = n.actions.session;
 acts.append(sessionControls(id, "Open session", session.offered, session.offered ? "Open a Rex session in " + session.cwd : session.why, (substrate) => act("session", n, { substrate })));
 if (n.pr) acts.append(link(n.pr.url, openText(n)));
 const last = results.get(id);
 return el("div", { class: "card" },
  el("div", {}, el("span", { class: "id", text: "#" + n.nodeId + " " }), link(n.url, n.title || "(title not read yet)"), document.createTextNode(" "), el("span", { class: "tag stale", text: n.reason.class })),
  el("div", { class: "facts", text: needsFacts(n) }),
  el("div", { class: "reason", text: n.reason.detail }),
  acts,
  last ? el("pre", { class: last.err ? "err" : "", text: last.text }) : null);
}
function renderNeeds(s) {
 const box = document.getElementById("needsyou");
 box.replaceChildren();
 const unchecked = s.needsYouUnchecked || [];
 if (unchecked.length > 0) {
  const errs = unchecked.filter((u) => u.error).map((u) => u.key + ": " + u.error);
  box.append(el("div", { class: "reason", text: unchecked.length + " awaiting-merge row(s) not yet checked for needs-eye (" + unchecked.map((u) => u.key).join(", ") + "): " + (errs.length > 0 ? "the label read failed — " + errs.join("; ") : "labels not read yet") }));
 }
 const entries = (s.needsYou || []).filter((n) => !n.queued);
 if (entries.length === 0) {
  if (unchecked.length === 0) box.append(empty("Nothing needs your attention."));
  return;
 }
 box.append(...entries.map(needsCard));
}
const KINDS = [["worker", "worker"], ["fix-pass", "fix pass"], ["review", "review"]];
const span = (text, cls) => el("span", { class: "line" + (cls ? " " + cls : ""), text });
const until = (min) => min === null ? "" : min === 0 ? " (reset reached)" : " (in " + (min >= 1440 ? (min / 1440).toFixed(1) + " d" : min >= 60 ? Math.floor(min / 60) + " h " + (min % 60) + " min" : min + " min") + ")";
const at = (iso) => new Date(iso).toLocaleString();
function quotaWindow(label, w) {
 if (!w) return label + ": not reported";
 return label + ": " + w.usedPct + "% used, threshold " + w.threshold.toFixed(1) + "% \u00B7 " + (w.resetsAt ? "resets " + at(w.resetsAt) + until(w.resetInMin) : "reset unknown");
}
function sessionCounts(label, c) {
 const kinds = KINDS.map(([k, name]) => {
  const n = c[k]; const bad = ["failed", "capped", "transient"].filter((o) => n[o] > 0).map((o) => n[o] + " " + o);
  return n.sessions + " " + name + (bad.length ? " (" + bad.join(", ") + ")" : "");
 });
 return label + ": " + kinds.join(" \u00B7 ");
}
function renderSubstrates(s) {
 const box = document.getElementById("substrates"); box.replaceChildren();
 if (!s.substrates || s.substrates.length === 0) { box.append(empty("No substrates.")); return; }
 box.append(el("ul", {}, ...s.substrates.map((sub) => {
  const lines = [];
  if (sub.quota === "none") lines.push(span("no credit reading (fallback only)"));
  else if (sub.quota === "unread") lines.push(span("no reading: treated as capped", "warn"));
  else {
   const grey = sub.fresh ? "" : "muted";
   lines.push(span(quotaWindow("5h", sub.fiveHour), grey), span(quotaWindow("7d", sub.sevenDay), grey));
   lines.push(span("read " + sub.ageMin + " min ago (max " + sub.maxAgeMin + " min)" + (sub.cappedUntil ? " \u00B7 capped until " + at(sub.cappedUntil) : sub.capped ? " \u00B7 capped until the next reading" : ""), grey));
  }
  lines.push(span("eligible now: " + sub.eligible.state + " \u00B7 " + sub.eligible.reason));
  if (!sub.sessions) lines.push(span("sessions: no session history to read", "muted"));
  else {
   const running = KINDS.filter(([k]) => sub.sessions.running[k] > 0).map(([k, name]) => sub.sessions.running[k] + " " + name);
   lines.push(span("running now: " + (running.length ? running.join(" \u00B7 ") : "none")));
   lines.push(span(sessionCounts("last 24 h", sub.sessions.day)), span(sessionCounts("last 7 d", sub.sessions.week)));
  }
  const last = sub.lastSession;
  if (sub.sessions) lines.push(span(last ? "last: #" + last.nodeId + " (" + last.repo + ") " + KINDS.find(([k]) => k === last.kind)[1] + ", started " + ago(last.startedAt) + (last.endedAt ? ", " + (last.outcome || "ended") : ", open") : "last: no session yet"));
  const tag = sub.eligible.state === "yes" ? "eligible" : sub.eligible.state === "stale" ? "stale" : "ineligible";
  return el("li", {}, el("span", { class: "t" }, el("strong", { text: sub.substrate.toUpperCase() }), ...lines), el("span", { class: sub.eligible.state === "no" ? "tag stale" : "tag", text: tag }));
 })));
}
function render(s) { renderMeta(s); renderCurrent(s); renderSubstrates(s); renderNext(s); renderAuto(s); renderNeeds(s); renderGrill(s); }
async function load() { try { const r = await fetch("/api/state", { cache: "no-store" }); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); render(j); } catch (e) { say("Could not read state: " + e.message, true); } }
document.getElementById("refresh").onclick = async () => { try { await post("/api/refresh"); say("Refreshing the frontier…"); setTimeout(load, 1500); } catch (e) { say(e.message, true); } };
load(); setInterval(load, 15000);
</script>
</body>
</html>`;
}

// ---- the server ----

/**
 * **The dashboard spends almost none of the principal's GitHub budget.**
 * Ranger's read-only PATs belong to the principal (`budget.ts`), so every
 * GraphQL point serve spends is one their own `gh`, sage and Claude sessions
 * cannot. So:
 *
 * - a registered map is shown from the frontier the tick cached in the
 *   journal (`frontier-cache.ts`) — no GitHub call at all;
 * - a serve-only map (#38) is read here, one map at a time, at most every
 *   `serve.refreshSec`, and only while the journal shows no cooldown on the
 *   token and `/rate_limit` (free) shows the allowance above
 *   `budget.graphqlFloor`; a refusal backs off in memory, doubling to an hour;
 * - the titles of in-flight nodes and the launch check use REST
 *   (`/repos/{repo}/issues/{id}`), a separate bucket from GraphQL;
 * - the "Needs you" issues and PRs (node #54) are REST too, read on every
 *   refresh whatever the frontier's backoff, with the read-only gate run once
 *   per repo per batch (`tokenBatch`). On a GitLab map (node #132) the same
 *   gate checks the `read_api` token, and issues, MRs and pipelines are read
 *   with glab through the GitLab port's transport and rules.
 */
export class ServeReader {
 extra = new Map<string, MapRead>();
 titles = new Map<string, string>();
 refreshing = false;
 lastError: string | null = null;
 private backoffUntil = 0;
 private strikes = 0;
 private wantedTitles = new Set<string>();
 /** "Needs you" details (node #54): issue labels by `repo#id`, PRs by `repo#pr`. */
 labels = new Map<string, string[]>();
 prs = new Map<string, PrView>();
 /**
  * Failed detail reads by key (`issue:repo#id`, `pr:repo#n`), kept apart from
  * the frontier's `lastError`; a key's entry goes when its read succeeds.
  */
 detailErrors = new Map<string, string>();
 private detailIssues = new Set<string>();
 private detailPrs = new Set<string>();
 /** Keys tried since they were last wanted fresh: a failed read waits for the timer. */
 private detailTried = new Set<string>();
 private detailing: Promise<void> | null = null;
 private readonly details: DetailReader;

 constructor(
  private readonly config: RangerConfig,
  private readonly maps: ServeMap[],
  private readonly journalPath: string,
  details?: DetailReader,
 ) {
  this.details = details ?? {
   issue: (repo, id, tokens) => readIssue(config, repo, id, tokens),
   pr: (repo, n, tokens) => readPrLive(config, repo, n, tokens),
  };
 }

 /**
  * The issues and PRs the "Needs you" rows show. Read by `refreshDetails`,
  * never from a state read: the dashboard spends REST on the refresh timer,
  * once for a row it has not tried yet, and after an action.
  */
 wantDetails(issues: string[], prs: string[]): void {
  this.detailIssues = new Set(issues);
  this.detailPrs = new Set(prs);
  // Drop what no row wants any more, so the caches hold today's candidates,
  // not every node the dashboard has ever shown.
  for (const key of this.labels.keys()) if (!this.detailIssues.has(key)) this.labels.delete(key);
  for (const key of this.prs.keys()) if (!this.detailPrs.has(key)) this.prs.delete(key);
  for (const set of [this.detailErrors, this.detailTried]) {
   for (const key of set.keys()) if (!this.wantedDetail(key)) set.delete(key);
  }
 }

 private wantedDetail(key: string): boolean {
  if (key.startsWith("issue:")) return this.detailIssues.has(key.slice("issue:".length));
  if (key.startsWith("pr:")) return this.detailPrs.has(key.slice("pr:".length));
  return false;
 }

 private unread(): { issues: string[]; prs: string[] } {
  return {
   issues: [...this.detailIssues].filter((k) => !this.labels.has(k) && !this.detailTried.has(`issue:${k}`)),
   prs: [...this.detailPrs].filter((k) => !this.prs.has(k) && !this.detailTried.has(`pr:${k}`)),
  };
 }

 /** A wanted issue or PR that has not been read, nor tried since it was wanted. */
 hasUnreadDetails(): boolean {
  const { issues, prs } = this.unread();
  return issues.length + prs.length > 0;
 }

 /** Forget an entry's details, so the next read takes them fresh (after an action). */
 forget(issue: string, pr: string | null): void {
  this.labels.delete(issue);
  this.detailTried.delete(`issue:${issue}`);
  if (pr !== null) {
   this.prs.delete(pr);
   this.detailTried.delete(`pr:${pr}`);
  }
 }

 /**
  * Read the details: only the untried ones (`all: false`, on a state read or
  * after an action), or every wanted one (the refresh timer). One read at a
  * time; a failed key is not retried until the timer comes round.
  */
 refreshDetails(all = false): Promise<void> {
  if (this.detailing !== null) return this.detailing;
  this.detailing = this.readDetails(all).finally(() => {
   this.detailing = null;
  });
  return this.detailing;
 }

 private async readDetails(all: boolean): Promise<void> {
  const keys = all ? { issues: [...this.detailIssues], prs: [...this.detailPrs] } : this.unread();
  // One gate per repo for the whole batch, not two REST calls before every read.
  const tokens = tokenBatch(this.config);
  const attempt = async (key: string, read: () => Promise<void>, unknown?: () => void): Promise<void> => {
   this.detailTried.add(key);
   try {
    await read();
    this.detailErrors.delete(key);
   } catch (error) {
    this.detailErrors.set(key, error instanceof Error ? error.message : String(error));
    unknown?.();
   }
  };
  // Issues and PRs are independent reads: one queue, a few at a time, so a
  // slow issue does not hold every PR (nor the refresh an action waits on).
  const jobs: (() => Promise<void>)[] = [
   ...keys.issues.map((key) => () =>
    attempt(`issue:${key}`, async () => {
     const { repo, iid: id } = decodeForgeKey(key);
     const issue = await this.details.issue(repo, id, tokens);
     if (issue === null) throw new Error("could not read the issue");
     this.labels.set(key, issue.labels);
     this.titles.set(key, issue.title);
    },
    // A failed refresh leaves the labels unknown, not as last read: a label
    // added since must not hide behind "nothing waits".
    () => this.labels.delete(key)),
   ),
   ...keys.prs.map((key) => () =>
    attempt(`pr:${key}`, async () => {
     const { repo, iid: n } = decodeForgeKey(key);
     const pr = await this.details.pr(repo, Number(n), tokens);
     if (pr === null) throw new Error("could not read the PR");
     this.prs.set(key, pr);
    }),
   ),
  ];
  let next = 0;
  const worker = async (): Promise<void> => {
   while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, jobs.length) }, worker));
 }

 /** Ask for titles of nodes no frontier names; fetched on the next refresh. */
 want(keys: string[]): void {
  for (const key of keys) if (!this.titles.has(key)) this.wantedTitles.add(key);
 }

 refresh(): void {
  // "Needs you" reads REST, apart from the frontier: a GraphQL backoff, a
  // deferral or a failed frontier read must not leave labels unknown and PR
  // reads stale until it clears.
  void this.refreshDetails(true);
  if (this.refreshing) return;
  this.refreshing = true;
  this.run()
   .then(() => {
    this.lastError = null;
   })
   .catch((error) => {
    this.lastError = error instanceof Error ? error.message : String(error);
   })
   .finally(() => {
    this.refreshing = false;
   });
 }

 private async run(): Promise<void> {
  const now = new Date();
  if (now.getTime() < this.backoffUntil) {
   throw new Error(`backing off GitHub until ${new Date(this.backoffUntil).toISOString()}`);
  }
  const registry = loadProbeRegistry();
  const tokens = tokenBatch(this.config);
  for (const map of this.maps.filter((m) => m.servedOnly)) {
   const prev = this.extra.get(map.key);
   const keep = (error: string): void => {
    this.extra.set(map.key, {
     ok: prev?.ok ?? false,
     frontier: prev?.frontier ?? [],
     readAt: prev?.readAt ?? null,
     source: "serve",
     error,
    });
   };
   let token: ResolvedToken;
   try { token = await tokens(map.repo); }
   catch (error) {
    if (isGithubRepo(map.repo)) throw error;
    keep(error instanceof Error ? error.message : String(error));
    continue;
   }
   const journal = Journal.openReadOnly(this.journalPath);
   const cooling = journal === null ? null : activeCooldown(journal, cooldownScope(map.repo, token.source), now);
   journal?.close();
   if (cooling !== null) {
    keep(`deferred: ${token.source} cooling down until ${cooling.until.toISOString()} (${cooling.reason})`);
    continue;
   }
   const budget = isGithubRepo(map.repo) ? await readGraphqlBudget(token.token, token.source) : null;
   if (budget !== null && budget.remaining < this.config.budget.graphqlFloor) {
    keep(`deferred: GraphQL allowance ${budget.remaining}/${budget.limit} under the floor of ${this.config.budget.graphqlFloor}`);
    continue;
   }
   try {
    const read = await graphFrontier(map.repo, map.root, token);
    this.extra.set(map.key, {
     ok: true,
     frontier: read.frontier.map((e: FrontierEntry) =>
      classify(e, map.repo, "none", registry, { botIdentity: this.config.bot.identity }),
     ),
     readAt: now.toISOString(),
     source: "serve",
    });
    this.strikes = 0;
   } catch (error) {
    if (!(error instanceof RateLimitError)) throw error;
    this.strikes += 1;
    const ms = Math.min(
     this.config.budget.rateLimitCooldownMin * 60_000 * 2 ** (this.strikes - 1),
     60 * 60_000,
    );
    this.backoffUntil = now.getTime() + ms;
    keep(`GitHub refused the read; backing off until ${new Date(this.backoffUntil).toISOString()}`);
    return;
   }
  }
  for (const key of [...this.wantedTitles]) {
   let decoded: ReturnType<typeof decodeForgeKey>;
   try {
    decoded = decodeForgeKey(key);
   } catch {
    // Legacy GitHub scalar ids can be inert display text, not readable iids.
    this.wantedTitles.delete(key);
    continue;
   }
   const { repo, iid: id } = decoded;
   const issue = await this.details.issue(repo, id, tokens);
   if (issue !== null) this.titles.set(key, issue.title);
   this.wantedTitles.delete(key);
  }
 }
}

/** How many "Needs you" REST reads run at once. */
export const DETAIL_CONCURRENCY = 4;

/** The REST reads behind "Needs you"; injected so no test runs `gh`. */
export interface DetailReader {
 issue: (repo: string, id: string, tokens: TokenBatch) => Promise<Pick<IssueRead, "title" | "labels"> | null>;
 pr: (repo: string, pr: number, tokens: TokenBatch) => Promise<PrView | null>;
}

interface IssueRead {
 title: string;
 state: string;
 assignees: string[];
 labels: string[];
 kind: string | null;
 autonomy: string | null;
}

/**
 * One REST GET under the read-only gate; null on any failure. `gh api` on
 * GitHub; on GitLab, `glab api` under the gate's per-call GLAB_CONFIG_DIR
 * with the checked `read_api` credential (`gitlabApiRead`), where `flags`
 * (gh's pagination) have no meaning.
 */
async function restRead(
 tokens: TokenBatch,
 repo: string,
 path: string,
 flags: string[] = [],
 runner: typeof runCmd = runCmd,
): Promise<unknown> {
 const token = await tokens(repo);
 if (!isGithubRepo(repo)) {
  if (flags.length > 0) throw new Error(`gh flags on a GitLab read: ${flags.join(" ")}`);
  const result = await gitlabApiRead(repo, token, path, runner);
  const { status, body } = parseGlabResponse(result);
  return result.code === 0 && status === 200 ? (body ?? null) : null;
 }
 const gated = gatedEnv(token.token);
 try {
  const result = await meteredGh({ component: "serve-read", source: token.source }, runner)("gh", ["api", path, ...flags], { env: gated.env, timeoutMs: 15_000 });
  if (result.code !== 0) return null;
  try {
   return JSON.parse(result.stdout) as unknown;
  } catch {
   return null;
  }
 } finally {
  gated.cleanup();
 }
}

/**
 * A PR and the CI state of its head, over REST under the read-only gate: run
 * once for both reads, or once for a whole refresh batch when `tokens` is given.
 * A GitLab MR is read through the GitLab port (`readMrLive`).
 */
export async function readPrLive(
 config: RangerConfig,
 repo: string,
 number: number,
 tokens: TokenBatch = tokenBatch(config),
 gitlab?: ForgeReadPort<ResolvedToken>,
): Promise<PrView | null> {
 if (!Number.isInteger(number) || number <= 0) return null;
 if (!isGithubRepo(repo)) return readMrLive(repo, number, tokens, gitlab);
 const raw = (await restRead(tokens, repo, `repos/${repo}/pulls/${number}`)) as Record<string, unknown> | null;
 if (raw === null) return null;
 const head = (raw.head ?? {}) as { sha?: unknown };
 const headSha = typeof head.sha === "string" ? head.sha : "";
 const terminal = raw.state === "closed" || raw.merged === true;
 // Every page: a failure on page two must not read as green. A closed or
 // merged PR offers no action its checks could gate, so they are not read.
 const readable = !terminal && /^[0-9a-f]{40}$/.test(headSha);
 let checks = readable
  ? checkRunsFromPages(
     await restRead(tokens, repo, `repos/${repo}/commits/${headSha}/check-runs?filter=latest&per_page=100`, [
      "--paginate",
      "--slurp",
     ]),
    )
  : null;
 // A token refused check runs (seelite's fine-grained one is) may still read
 // the Actions workflow runs: shown, marked as Actions-only, never merged on.
 let ciSource: "checks" | "actions" | undefined = checks === null ? undefined : "checks";
 if (readable && checks === null) {
  checks = workflowRunsFromPages(
   await restRead(tokens, repo, `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`, ["--paginate", "--slurp"]),
   headSha,
  );
  if (checks !== null) ciSource = "actions";
 }
 return {
  number,
  url: changeRequestUrl(repo, number, typeof raw.html_url === "string" ? raw.html_url : undefined),
  state: raw.state === "closed" ? "closed" : "open",
  merged: raw.merged === true,
  draft: raw.draft === true,
  headSha,
  mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
  ci: terminal ? "not-read" : checks === null ? "unreadable" : ciState(checks),
  ...(ciSource === undefined || terminal ? {} : { ciSource }),
  readAt: new Date().toISOString(),
 };
}

export function workerLogOf(config: RangerConfig, repo: string, nodeId: string): string | null {
 const journalPath = expandHome(config.state.journalPath);
 const journal = Journal.openReadOnly(journalPath, config.maps, config.workers.laneSlots, config.workers.jobSlots);
 if (journal === null) return null;
 try {
  const row = journal.getWorker(nodeId, repo);
  return row === null ? null : existingWorkerLog(journalPath, repo, nodeId, row.generation);
 } finally {
  journal.close();
 }
}

/**
 * How many commits the PR's head is behind its base branch (ranger issue
 * #229), by GitHub's compare under the read gate. Null on GitLab or on any
 * failed read: the session prompt then leaves the line out.
 */
export async function readBehindBase(
 config: RangerConfig,
 repo: string,
 number: number,
 tokens: TokenBatch = tokenBatch(config),
): Promise<BehindBase | null> {
 if (!Number.isInteger(number) || number <= 0 || !isGithubRepo(repo)) return null;
 const pr = (await restRead(tokens, repo, `repos/${repo}/pulls/${number}`)) as Record<string, unknown> | null;
 const base = (pr?.base ?? {}) as { ref?: unknown };
 const head = (pr?.head ?? {}) as { sha?: unknown };
 if (typeof base.ref !== "string" || !/^[\w./-]+$/.test(base.ref)) return null;
 if (typeof head.sha !== "string" || !/^[0-9a-f]{40}$/.test(head.sha)) return null;
 const compare = (await restRead(
  tokens,
  repo,
  `repos/${repo}/compare/${encodeURIComponent(base.ref)}...${head.sha}?per_page=1`,
 )) as { behind_by?: unknown } | null;
 const behind = compare?.behind_by;
 return typeof behind === "number" && Number.isInteger(behind) && behind >= 0 ? { base: base.ref, behind } : null;
}

/** The dashboard's CI word for a port verdict. */
const ciOfVerdict = (verdict: CiVerdict): PrView["ci"] =>
 verdict.state === "green" ? "green" : verdict.state === "red" ? "failed" : "pending";

/**
 * A GitLab MR, its merge state and the pipeline verdict at its head, through
 * the GitLab port under the read gate (node #132): the token the batch's
 * gate checked for this project, never a glab login. A closed or merged MR
 * offers nothing its pipeline could gate, so that is not read; a failed
 * pipeline read is `unreadable`, never green. A failed MR read throws, with
 * the port's reason.
 */
export async function readMrLive(
 repo: string,
 number: number,
 tokens: TokenBatch,
 port: ForgeReadPort<ResolvedToken> = new GitLabReadPort(),
): Promise<PrView> {
 const token = await tokens(repo);
 const mr = await port.getPr(repo, number, token);
 const terminal = mr.state !== "open";
 let ci: PrView["ci"] = "not-read";
 if (!terminal) {
  try {
   ci = ciOfVerdict(await port.ciVerdictFor(repo, mr.headSha, token, "merge"));
  } catch {
   ci = "unreadable";
  }
 }
 return {
  number,
  url: changeRequestUrl(repo, number, mr.webUrl),
  state: mr.state === "open" ? "open" : "closed",
  merged: mr.state === "merged",
  draft: mr.draft,
  headSha: mr.headSha,
  mergeable: mr.mergeState === "mergeable" ? true : mr.mergeState === "pending" ? null : false,
  mergeState: mr.mergeState,
  ...(mr.mergeDetail === undefined ? {} : { mergeDetail: mr.mergeDetail }),
  ...(mr.mergeInProgress ? { merging: true as const } : {}),
  ci,
  readAt: new Date().toISOString(),
 };
}

/**
 * Every check run on `sha`, read with `gh` under `env`: the merge's own
 * environment, so whatever account `gh` has stored under HOME (the
 * principal's, on this machine), with the machine account's credentials
 * removed. Classified like the merge gate does. On GitLab, the pipeline
 * verdict read with `glab` the same way. Null when the read fails or comes
 * back malformed.
 */
export async function verifyChecksAs(
 repo: string,
 sha: string,
 env: Record<string, string>,
 runner: typeof runCmd = runCmd,
): Promise<PrView["ci"] | null> {
 if (!/^[0-9a-f]{40}$/.test(sha)) return null;
 if (!isGithubRepo(repo)) {
  // GitLab: the pipeline verdict, by the port's own rules, under the glab
  // login `env` leads to (the principal's: the merge's environment).
  try {
   return ciOfVerdict(await gitlabLoginCiVerdict(repo, sha, env, runner));
  } catch {
   return null;
  }
 }
 const result = await meteredGh({ component: "serve-merge-checks", source: "merge-environment" }, runner)(
  "gh",
  ["api", `repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`, "--paginate", "--slurp"],
  { env, timeoutMs: 15_000 },
 );
 if (result.code !== 0) return null;
 let raw: unknown;
 try {
  raw = JSON.parse(result.stdout);
 } catch {
  return null;
 }
 const checks = checkRunsFromPages(raw);
 return checks === null ? null : ciState(checks);
}

/**
 * One issue over REST under the read-only gate: no GraphQL. Null if
 * unreadable. A GitLab issue (`projects/:id/issues/:iid`) is read through
 * the same gated transport and checked by the GitLab port's parser.
 */
export async function readIssue(
 config: RangerConfig,
 repo: string,
 id: string,
 tokens: TokenBatch = tokenBatch(config),
 runner: typeof runCmd = runCmd,
): Promise<IssueRead | null> {
 if (!ID_PATTERN.test(id)) return null;
 let raw: { title?: string; state?: string; assignees?: string[]; labels?: string[]; body?: string | null };
 if (isGithubRepo(repo)) {
  const gh = (await restRead(tokens, repo, `repos/${repo}/issues/${id}`, [], runner)) as {
   title?: string;
   state?: string;
   assignees?: { login?: string }[];
   labels?: ({ name?: string } | string)[];
   body?: string | null;
  } | null;
  if (gh === null || typeof gh !== "object") return null;
  raw = {
   ...gh,
   assignees: (gh.assignees ?? []).map((a) => a.login ?? ""),
   labels: (gh.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
  };
 } else {
  const endpoint = gitlabIssueEndpoint(repo, Number(id));
  const gl = await restRead(tokens, repo, endpoint, [], runner);
  if (gl === null) return null;
  raw = parseGitLabIssue(gl, Number(id), endpoint);
 }
 // The node's kind is in its typed block, which the verbs write (#89-style
 // `soma:work-graph-node` JSON in an HTML comment).
 const block = /<!--\s*soma:work-graph-node\s*([\s\S]*?)-->/.exec(raw.body ?? "")?.[1];
 let kind: string | null = null;
 let autonomy: string | null = null;
 if (block !== undefined) {
  try {
   const typed = JSON.parse(block) as { kind?: string; autonomy?: string };
   kind = typed.kind ?? null;
   autonomy = typed.autonomy ?? null;
  } catch {
   kind = null;
  }
 }
 return {
  title: raw.title ?? "",
  state: raw.state ?? "unknown",
  assignees: (raw.assignees ?? []).filter(Boolean),
  labels: (raw.labels ?? []).filter(Boolean),
  kind,
  autonomy,
 };
}

export function stateFromJournal(
 config: RangerConfig,
 maps: ServeMap[],
 reader: ServeReader,
 now = new Date(),
 hostLoad: HostLoad = realHostLoad,
 capture?: PlacementCapture,
): DashboardState {
 const journal = Journal.openReadOnly(expandHome(config.state.journalPath), config.maps, config.workers.laneSlots, config.workers.jobSlots);
 try {
  const registry = loadProbeRegistry();
  const reports = new Map<string, MapRead>();
  for (const map of maps) {
   if (map.servedOnly) {
    reports.set(
     map.key,
     reader.extra.get(map.key) ?? {
      ok: false,
      error: "not read yet",
      frontier: [],
      readAt: null,
      source: "serve",
     },
    );
    continue;
   }
   const cached = journal === null ? null : cachedFrontier(journal, map.repo, map.root);
   reports.set(
    map.key,
    cached === null
     ? {
        ok: false,
        error: "ranger has not cached this map's frontier yet; the next tick does",
        frontier: [],
        readAt: null,
        source: "ranger",
       }
     : {
        ok: true,
        frontier: classifyFrontier(cached.frontier.frontier, map, registry, config.bot.identity, cached.briefs, {
         principal: principalLoginForRepo(config, map.repo),
         rootAuthor: journal === null ? undefined : cachedRootAuthor(journal, map.repo, map.root),
        }),
        readAt: cached.fetchedAt,
        source: "ranger",
       },
   );
  }
  const vetoes = journal?.listVetoes() ?? [];
  const workers = journal?.listWorkers() ?? [];
  const resumeQueue = journal?.listResumeQueue() ?? [];
  const sessions = journal?.listSubstrateSessions(new Date(now.getTime() - 7 * 24 * 60 * 60_000)) ?? null;
  const laneHolders = { visual: journal?.laneHolder("visual") ?? null, headless: journal?.laneHolder("headless") ?? null };
  const occupancy = (lane: ImplementLane): LaneOccupancy => {
   const o = journal?.laneOccupancy(lane);
   return o ?? { workers: 0, workerSlots: 1, jobs: 0, jobSlots: 1 };
  };
  const laneOccupancy = { visual: occupancy("visual"), headless: occupancy("headless") };
  const recoveries = new Map<string, ReturnType<typeof activeRecovery>>();
  const recovery = (repo: string, nodeId: string) => {
   const key = nodeRecoveryScope(repo, nodeId);
   const cached = recoveries.get(key);
   if (cached !== undefined) return cached;
   const value = journal === null ? null : activeRecovery(journal, key);
   recoveries.set(key, value);
   return value;
  };
  const entryInputs: Parameters<typeof needsYouEntries>[0] = {
   resumeQueue,
   laneHolders,
   maps,
   workers,
   events: (repo, nodeId) => journal?.listNodeEvents(repo, nodeId) ?? [],
   labels: (repo, nodeId) => reader.labels.get(nodeKey(repo, nodeId)) ?? null,
   prs: (repo, pr) => reader.prs.get(nodeKey(repo, pr)) ?? null,
   prError: (repo, pr) => reader.detailErrors.get(`pr:${nodeKey(repo, pr)}`) ?? null,
   titleOf: (repo, nodeId) => {
    for (const map of maps) {
     if (map.repo !== repo) continue;
     const hit = reports.get(map.key)?.frontier.find((n) => n.id === nodeId)?.title;
     if (hit !== undefined) return hit;
    }
    return reader.titles.get(nodeKey(repo, nodeId)) ?? null;
   },
   recovery,
   reviewRounds: config.workers.reviewRounds,
   exists: existsSync,
  };
  const needsYou = needsYouEntries(entryInputs);
  const awaitingMerge = awaitingMergeEntries(entryInputs);
  const needsYouUnchecked = uncheckedNeedsEye({
   maps,
   workers,
   labels: (repo, nodeId) => reader.labels.get(nodeKey(repo, nodeId)) ?? null,
  }).map((key) => ({ key, error: reader.detailErrors.get(`issue:${key}`) ?? null }));
  // Details for every row that may need the principal: an awaiting-merge row
  // shows only once its labels say needs-eye.
  const candidates = workers.filter(
   (w) =>
    (w.status === "parked" || w.status === "failed" || w.status === "awaiting-merge") &&
    maps.some((m) => m.repo === w.repo && m.root === w.root),
  );
  reader.wantDetails(
   candidates.map((w) => nodeKey(w.repo, w.nodeId)),
   candidates.filter((w) => w.prNumber !== null).map((w) => nodeKey(w.repo, w.prNumber!)),
  );
  const state = assembleState({
   maps,
   reports,
   titles: reader.titles,
   workers,
   needsYou,
   needsYouUnchecked,
   awaitingMerge,
   lastImplementMaps: lastImplementMaps(journal),
   laneHolders,
   laneOccupancy,
   resumeQueue,
   paused: journal?.isPaused() ?? false,
   resumeHold: entry => journal === null ? null : queueHold(journal, config, entry, now),
   drains: journal === null ? undefined : readDrains(journal, config.maps),
   spawnsToday: journal?.spawnsToday(now) ?? 0,
   spawnCap: config.workers.spawnCapPerDay,
   hostLoad: hostLoad(),
   busyLoad: config.workers.busyLoad,
   laneBusyLoad: config.workers.laneBusyLoad,
   vetoed: (id, repo) => vetoes.some((v) => vetoApplies(v, id, repo)),
   pidAlive: defaultPidAlive,
   refreshing: reader.refreshing,
   refreshError: reader.lastError,
   now,
   openSessions: (sessions ?? []).filter((row) => row.endedAt === null),
   substrates: substrateUsageViews({
    readings: journal?.listSubstrateReadings() ?? [],
    sessions,
    lastSession: (substrate) => journal?.lastSubstrateSession(substrate) ?? null,
    live: liveSession(workers, defaultPidAlive),
    config: config.substrates,
    now,
   }),
  });
  reader.want(
   state.current.filter((j) => j.title === null).map((j) => nodeKey(j.repo, j.nodeId)),
  );
  const snapshot = withLiveWork(state, journal, workers, config.maps, recovery);
  if (journal && state.refreshError === null && config.maps.some(map => map.workerBackend?.kind === "ssh")) {
   capture?.({ maps: config.maps, workers, journal, reports, now: now.getTime(), frontierMaxAgeMs: config.budget.frontierMaxAgeMin * 60_000 });
  }
  return snapshot;
 } finally {
  journal?.close();
 }
}

/** The live check behind `verifyGrilling`: one REST read under the read-only gate. */
export async function verifyGrillingLive(
 config: RangerConfig,
 map: DashboardMap,
 nodeId: string,
 kind = "grilling",
): Promise<string | null> {
 try {
  const issue = await readIssue(config, map.repo, nodeId);
  if (issue === null) return `could not read #${nodeId} live`;
  if (issue.state !== "open") return `#${nodeId} is ${issue.state} now`;
  if (issue.kind !== kind) return `#${nodeId} is a ${issue.kind ?? "untyped node"} now`;
  // A decision opens a session only while it is still the principal's to propose.
  if (kind !== "grilling" && issue.autonomy !== "propose") return `#${nodeId} is ${issue.autonomy ?? "untyped"} now, not propose`;
  if (issue.assignees.length > 0) return `#${nodeId} is claimed by ${issue.assignees.join(", ")}`;
  return null;
 } catch (error) {
  return `could not read #${nodeId} live: ${error instanceof Error ? error.message : String(error)}`;
 }
}

/**
 * Run an action's child and wait for its exit, keeping the tail of its
 * stderr for the page. `resume-node` returns once it has detached run-node,
 * so waiting on it is short; the child is detached all the same, so a serve
 * restart never takes a resume down with it.
 */
export const spawnAction: ActionRunner = (argv, env, opts) =>
 new Promise((done) => {
  const [command, ...args] = argv;
  let stderr = "";
  let settled = false;
  let markExited: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
   markExited = resolve;
  });
  const settle = (code: number | null, extra = "") => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   done({ code, stderr: (stderr + extra).slice(-4000), exited });
  };
  const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"], detached: opts.detached });
  // The page is answered at the timeout; the child is not killed (a resume
  // cut mid-journal-write is worse than a slow one), and `exited` keeps the
  // node held until it really ends.
  const timer = setTimeout(() => settle(null, `\n(no exit after ${ACTION_TIMEOUT_MS / 1000} s; still running)`), ACTION_TIMEOUT_MS);
  child.stderr?.on("data", (chunk: Buffer) => {
   stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.on("error", (error) => {
   settle(null, `could not start ${command}: ${error.message}`);
   markExited();
  });
  child.on("close", (code) => {
   settle(code);
   markExited();
  });
  if (opts.detached) child.unref();
 });

const ACTION_TIMEOUT_MS = 120_000;

/**
 * Every served repo's read-only token must be set before the dashboard
 * listens. Started outside `~/bin/ranger` (which exports them from the
 * keychain), a dashboard used to come up and show "the read failed" on every
 * PR of a repo whose token was missing (2026-10-05); it now refuses to
 * start, naming each missing token.
 */
export function assertReadOnlyTokens(
 config: RangerConfig,
 maps: { repo: string }[],
 env: NodeJS.ProcessEnv = process.env,
): void {
 const unset = new Map<string, string[]>(); // token env -> the repos that need it
 const other: string[] = [];
 for (const repo of [...new Set(maps.map((m) => m.repo))]) {
  try {
   resolveReadOnlyToken(config, repo, env);
  } catch (error) {
   const message = error instanceof Error ? error.message : String(error);
   const name = /read-only token env (\S+) is unset/.exec(message)?.[1];
   if (name === undefined) other.push(message);
   else unset.set(name, [...(unset.get(name) ?? []), repo]);
  }
 }
 const lines = [
  ...[...unset].map(
   ([name, repos]) =>
    `read-only token env ${name} is unset (needed for ${repos.join(", ")}) — refusing to fall back to the gh keyring, which is write-capable`,
  ),
  ...other,
 ];
 if (lines.length > 0) {
  throw new Error(
   `${lines.join("\n")}\nStart the dashboard through ~/bin/ranger serve, which exports the read-only tokens from the keychain.`,
  );
 }
}

export function startServe(opts: {
 config: RangerConfig;
 /** The ranger.yaml this was loaded from; `resume-node` and `build-now` are run with the same one. */
 configPath?: string;
 port?: number;
 open?: boolean;
 /** The environment the read-only tokens are read from (tests pass their own). */
 env?: NodeJS.ProcessEnv;
 log?: (line: string) => void;
 exit?: (code: number) => void;
}): { url: string; stop: () => void } {
 const serve = serveConfig(opts.config);
 const port = opts.port ?? serve.port;
 const token = randomBytes(24).toString("hex");
 const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
 const exit = opts.exit ?? ((code: number) => process.exit(code));
 let startedBehindJournal = false;
 try {
  Journal.openReadOnly(expandHome(opts.config.state.journalPath), opts.config.maps)?.close();
 } catch (error) {
  if (!(error instanceof ForeignMigrationError)) throw error;
  startedBehindJournal = true;
  log(`ranger serve: ${error.message}\nranger serve: staying up to show this on the page.`);
 }
 let stopping = false;
 const maps = servedMaps(opts.config);
 assertReadOnlyTokens(opts.config, maps, opts.env);
 const reader = new ServeReader(
  opts.config,
  maps,
  expandHome(opts.config.state.journalPath),
 );
 reader.refresh();
 const timer = setInterval(() => reader.refresh(), serve.refreshSec * 1000);
 const handler = createHandler({
  port,
  token,
  getState: capture => {
   const state = stateFromJournal(opts.config, maps, reader, new Date(), realHostLoad, capture);
   // A row that newly needs the principal gets its PR and labels read now,
   // not on the next timer.
   if (reader.hasUnreadDetails()) void reader.refreshDetails();
   return state;
  },
  refresh: () => reader.refresh(),
  onForeignMigration: (error) => {
   if (startedBehindJournal || stopping) return;
   stopping = true;
   log(`ranger serve: ${error.message}\nranger serve: exiting so launchd restarts it on the code now on disk.`);
   exit(1);
  },
  launch: spawnLaunch,
  verifyGrilling: (map, nodeId, kind) => verifyGrillingLive(opts.config, map, nodeId, kind),
  buildNow: {
   command: (map, nodeId) =>
    opts.configPath === undefined
     ? null
     : buildNowArgv({ bin: expandHome(RANGER_BIN), key: map.key, nodeId, configPath: opts.configPath }),
   runVerb: (argv, env) => runVerb(argv, env),
  },
  actions: {
   run: spawnAction,
   rangerBin: expandHome("~/bin/ranger"),
   configPath: opts.configPath,
   readPr: (repo, pr) => readPrLive(opts.config, repo, pr),
   verifyChecks: verifyChecksAs,
   exists: existsSync,
   workerLog: (repo, nodeId) => workerLogOf(opts.config, repo, nodeId),
   behindBase: (repo, pr) => readBehindBase(opts.config, repo, pr),
   after: (entry) => {
    reader.forget(nodeKey(entry.repo, entry.nodeId), entry.pr === null ? null : nodeKey(entry.repo, entry.pr.number));
    void reader.refreshDetails();
   },
  },
 });
 const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: (req, srv) => {
   // A build-now answer waits for the verb (BUILD_NOW_WAIT_MS), longer than
   // Bun's default 10 s idle timeout would keep the connection open.
   if (new URL(req.url).pathname === "/api/build-now") srv.timeout(req, 0);
   return handler(req);
  },
 });
 const url = `http://127.0.0.1:${port}/`;
 if (opts.open === true) spawnLaunch(["open", url], childEnv(process.env));
 return {
  url,
  stop: () => {
   clearInterval(timer);
   server.stop();
  },
 };
}
