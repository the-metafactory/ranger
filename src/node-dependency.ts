import { spawningEnabled } from "./spawn.ts";
import { OperationFailure } from "./operation-outcome.ts";
import { z } from "zod";
import type { RangerConfig, RangerMapConfig } from "./config.ts";
import type { Journal, SubstrateReading, WorkerRow } from "./journal.ts";
import { requireEndpoint, requireReachable, type EndpointLookup, type EndpointProbe, type DependencyCheck } from "./endpoint.ts";
import { buildQuotaSubstrates, freshReadings, selectSubstrate, type SubstrateName, type SubstrateReaders } from "./substrate.ts";
import { SUBSTRATE_NAMES } from "./store/schema.ts";
import { BUILD_SHARE_WINDOW_MS, buildSubstrates, selectForBuild } from "./substrate-policy.ts";

export interface NodePreflightResult { substrate?: SubstrateName; checks: DependencyCheck[] }
export interface DispatchDeps { nodeSelector?: NodeSelector; endpointProbe?: EndpointProbe; endpointLookup?: EndpointLookup }
export type NodeSelector = (map: RangerMapConfig, lane: "implement" | "research") => Promise<SubstrateName | null>;
export async function selectNodeSubstrate(journal: Journal, config: RangerConfig, excluded: ReadonlySet<SubstrateName>, readers?: SubstrateReaders) {
 return selectSubstrate(journal, { config: config.substrates, excluded, readers, pick: selectForBuild, refresh: buildQuotaSubstrates(config) });
}
export function defaultNodeSelector(config: RangerConfig, journal: Journal, readers?: SubstrateReaders): NodeSelector {
 let readings: Promise<SubstrateReading[]> | undefined;
 let recentBuilds: Partial<Record<SubstrateName, number>> | undefined;
 return async (_map, lane) => {
  if (lane === "research") return "claude";
  const now = new Date();
  readings ??= freshReadings(journal, config.substrates, now, readers, buildQuotaSubstrates(config));
  recentBuilds ??= journal.buildCountsSince(new Date(now.getTime() - BUILD_SHARE_WINDOW_MS));
  const substrate = selectForBuild({ readings: await readings, now, config: config.substrates, recentBuilds });
  if (substrate !== null) recentBuilds[substrate] = (recentBuilds[substrate] ?? 0) + 1;
  return substrate;
 };
}
export async function nodePreflight(args: {
 config?: RangerConfig; map: RangerMapConfig; lane: "implement" | "research"; requiresModel: boolean;
 selector?: NodeSelector; probe?: EndpointProbe; lookup?: EndpointLookup;
}): Promise<NodePreflightResult> {
 const checks: DependencyCheck[] = [];
 const dependency = await requireReachable(args.map.reachable, args.probe);
 if (dependency !== undefined) checks.push(dependency);
 if (!args.requiresModel) return { checks };
 if (args.map.workerBackend?.kind === "ssh") {
  if (args.lane === "implement" && (!args.config || !buildSubstrates(args.config.substrates).includes("codex"))) {
   throw new OperationFailure({ kind: "human", operation: "node-selection", evidence: "SSH worker requires Codex in substrates.builds",
    action: "check the map worker backend and the allowed build substrates" });
  }
  return { substrate: "codex", checks };
 }
 if (args.selector === undefined || process.env.RANGER_WORKER_CMD) return { checks };
 if (args.config === undefined) throw new OperationFailure({ kind: "unknown", operation: "node-selection", evidence: "model dispatch has no configuration", action: "supply the model dispatch configuration" });
 const selected = await args.selector(args.map, args.lane);
 if (selected === null) return { checks };
 const model = await requireEndpoint(args.config, selected, undefined, args.probe, args.lookup);
 if (model !== undefined) checks.push(model);
 return { substrate: selected, checks };
}
export function resolveNodeSelector(ctx: DispatchDeps & { config: RangerConfig; journal: Journal; spawnRunNode?: unknown }): NodeSelector | undefined {
 return ctx.nodeSelector ?? (ctx.spawnRunNode === undefined && spawningEnabled() ? defaultNodeSelector(ctx.config, ctx.journal) : undefined);
}
export function workerPreflight(row: Pick<WorkerRow, "worktree" | "phase" | "lane">, map: RangerMapConfig,
 deps: DispatchDeps & { config?: RangerConfig }): Promise<NodePreflightResult | undefined> {
 if (row.phase === "close") return Promise.resolve(undefined);
 return nodePreflight({ config: deps.config, map, lane: row.lane === "research" ? "research" : "implement", requiresModel: row.worktree === null,
  selector: deps.nodeSelector, probe: deps.endpointProbe, lookup: deps.endpointLookup });
}

const pinnedSchema = z.object({ generation: z.number().int(), substrate: z.enum(SUBSTRATE_NAMES) });
const key = (repo: string, nodeId: string) => `dispatch-substrate:${repo}#${nodeId}`;
export function pinNodeSubstrate(journal: Journal, owner: { nodeId: string; repo: string; generation: number }, substrate: SubstrateName): boolean {
 return journal.recoveryTransaction(owner, () => {
  if (!journal.updateReservation(owner.nodeId, owner.repo, owner.generation, { substrate })) return false;
  journal.setHealth(key(owner.repo, owner.nodeId), JSON.stringify({ generation: owner.generation, substrate }));
  return true;
 });
}
export function pinnedNodeSubstrate(journal: Journal, repo: string, nodeId: string, generation: number): SubstrateName | undefined {
 const raw = journal.getHealth(key(repo, nodeId));
 if (raw === null) return undefined;
 try {
  const pin = pinnedSchema.parse(JSON.parse(raw));
  return pin.generation === generation ? pin.substrate : undefined;
 } catch { return undefined; }
}
