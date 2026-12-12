import type { RangerConfig } from "./config.ts";
import { somaRepo } from "./graph.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import { mapKey } from "./maps.ts";
import { projectPlacement, type PlacementObservation } from "./placement-observation.ts";
import { listPlacementObservations } from "./remote-test/placement.ts";
import { placementEvidence } from "./remote-test/placement-evidence.ts";
import { workerScopeId } from "./remote-test/worker-ledger.ts";
import type { DashboardState, MapRead } from "./serve.ts";

interface Source {
 maps: RangerConfig["maps"];
 workers: WorkerRow[];
 journal: Journal;
 reports: Map<string, MapRead>;
 now: number;
 frontierMaxAgeMs: number;
}

export type PlacementCapture = (input: Source) => void;
export interface PlacementSnapshot {
 version: 1;
 generatedAt: string;
 observations: PlacementObservation[];
}

interface Scope {
 repository: string;
 scopeId: string;
 worker?: WorkerRow;
 generation?: number;
}

function authorizedScopes({ maps, workers, reports, now, frontierMaxAgeMs }: Source) {
 const roots = new Map<string, Map<string, Scope>>();
 let count = 0;
 for (const map of maps) {
  const backend = map.workerBackend;
  if (backend?.kind !== "ssh") continue;
  const repository = somaRepo(map.repo);
  const scopes = roots.get(backend.stateRoot) ?? new Map<string, Scope>();
  roots.set(backend.stateRoot, scopes);
  const allowed = map.nodes && new Set(map.nodes);
  const skipped = new Set(map.skip);
  const add = (nodeId: string, worker?: WorkerRow) => {
   if (skipped.has(nodeId) || (allowed && !allowed.has(nodeId))) return;
   const scopeId = workerScopeId(repository, map.root, nodeId);
   if (!scopes.has(scopeId) && ++count > 4096) throw Error("Too many placement scopes");
   if (worker || !scopes.has(scopeId)) scopes.set(scopeId, { repository, scopeId, worker, generation: worker?.generation });
  };
  const report = reports.get(mapKey(map));
  if (allowed) {
   for (const nodeId of allowed) add(nodeId);
  } else {
   if (!report?.ok || !report.readAt) return;
   const age = now - Date.parse(report.readAt);
   if (!(age >= 0 && age < frontierMaxAgeMs)) return;
   for (const node of report.frontier) add(node.id);
  }
  for (const worker of workers) {
   if (worker.repo === map.repo && worker.root === map.root) add(worker.nodeId, worker);
  }
 }
 return roots;
}

const timeoutMs = 120;
const concurrentValidations = 4;

async function observations(input: Source): Promise<PlacementObservation[] | undefined> {
 const deadline = performance.now() + timeoutMs;
 const roots = authorizedScopes(input);
 if (!roots?.size || roots.size > 16) return;
 const workers = [...roots.values()].flatMap(scopes => [...scopes.values()].flatMap(s => s.worker ?? []));
 const identities = input.journal.liveWorkFactsFor(workers);
 const results: PlacementObservation[] = [];
 for (const [root, scopes] of roots) {
  if (!scopes.size || performance.now() >= deadline) return;
  const records = await listPlacementObservations(root, [...scopes.values()]);
  if (!records || records.length + results.length > 128) return;
  for (let i = 0; i < records.length; i += concurrentValidations) {
   if (performance.now() >= deadline) return;
   const batch = records.slice(i, i + concurrentValidations);
   const projected = await Promise.all(batch.map(async ({ record, progress }) => {
    const scope = scopes.get(record.scopeId);
    if (scope?.repository !== record.repository) return;
    const worker = scope.worker;
    if (record.generation !== undefined && worker?.generation !== record.generation) return;
    const identity = worker && identities?.get(worker);
    if (record.jobId && (!identity || identity.attemptId !== record.attemptId)) return;
    const evidence = record.jobId && identity?.sessionId === record.sessionId
     ? await placementEvidence(root, record, progress) : { receipt: "unknown" as const };
    return projectPlacement({ record, evidence, worker, identity, now: input.now });
   }));
   for (const result of projected) {
    if (!result) return;
    results.push(result);
   }
  }
 }
 return performance.now() < deadline ? results : undefined;
}

export async function dashboardWithPlacement(read: (capture: PlacementCapture) => DashboardState): Promise<DashboardState> {
 let pending: Promise<PlacementObservation[] | undefined> | undefined;
 const state = read(input => { pending = observations(input); });
 if (!pending) return state;
 let timer: Timer | undefined;
 try {
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(resolve, timeoutMs); });
  const result = await Promise.race([pending, timeout]);
  if (!result) return state;
  const enriched: DashboardState = { ...state, placement: { version: 1, generatedAt: state.generatedAt, observations: result } };
  return Buffer.byteLength(JSON.stringify(enriched)) <= 4 * 1024 * 1024 ? enriched : state;
 } catch (error) {
  if (!(error instanceof Error)) throw error;
  return state;
 } finally {
  clearTimeout(timer);
 }
}
