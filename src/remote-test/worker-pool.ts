import { isAbsolute } from "node:path";
import { z } from "zod";
import { PlacementHandleSchema } from "./placement-intent.ts";
import { PlacementCandidateSchema, PlacementSampleSchema, type PlacementCandidate } from "./placement.ts";
import { readSavedWorkerEvidence } from "./private-io.ts";
import { workerBundleDigest } from "./worker-ledger.ts";
import { WorkerSshTargetSchema, type WorkerSshTarget } from "./worker-request.ts";

const member = PlacementCandidateSchema.pick({ handle: true, alias: true, hostId: true }).extend({
 endpoint: WorkerSshTargetSchema,
 manualOnly: z.boolean().default(false),
 capacityFile: z.string().max(4096).refine(isAbsolute),
}).strict();

const poolSchema = z.object({
 defaultTarget: PlacementHandleSchema,
 exclude: z.array(PlacementHandleSchema).max(32).default([]),
 targets: z.array(member).min(1).max(2),
}).strict().refine(({ defaultTarget, targets }) => {
 const ids = (read: (item: z.infer<typeof member>) => string) => new Set(targets.map(read)).size === targets.length;
 return targets.some(t => t.handle === defaultTarget) && ids(t => t.handle) && ids(t => t.alias.toLowerCase()) &&
  ids(t => t.hostId) && ids(t => t.endpoint.executorId) && ids(t => t.endpoint.target.replace(/^.*@/, "").toLowerCase());
}, "Expected a configured default and distinct worker hosts, executors, handles and aliases");

export type WorkerPool = z.infer<typeof poolSchema>;
const config = z.union([WorkerSshTargetSchema, poolSchema]);

export async function readWorkerConfig(path: string) {
 return config.parse(await readSavedWorkerEvidence(path));
}

export function memberFor(pool: WorkerPool, executorId: string) {
 const match = pool.targets.find(t => t.endpoint.executorId === executorId);
 if (!match) throw Error("Original worker executor is not configured");
 return match;
}

const reading = PlacementCandidateSchema.pick({ executorId: true, hostId: true, repository: true }).extend({
 sample: PlacementSampleSchema,
}).strict();

async function capacity({ endpoint, hostId, capacityFile }: z.infer<typeof member>) {
 try {
  const result = reading.safeParse(await readSavedWorkerEvidence(capacityFile));
  if (result.success && result.data.executorId === endpoint.executorId && result.data.hostId === hostId &&
      result.data.repository === endpoint.repository) return result.data.sample;
 } catch (error) {
  if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
 }
}

export function endpointDigest({ target, remoteCli, remoteConfig }: WorkerSshTarget) {
 return workerBundleDigest(Buffer.from(JSON.stringify([target, remoteCli, remoteConfig])));
}

export function poolCandidates(pool: WorkerPool, startedAt: number): Promise<PlacementCandidate[]> {
 return Promise.all(pool.targets.map(async item => ({
  deadlineMs: startedAt + item.endpoint.timeoutSeconds * 1000,
  endpointDigest: endpointDigest(item.endpoint), executorId: item.endpoint.executorId, repository: item.endpoint.repository, hostId: item.hostId,
  alias: item.alias, handle: item.handle, manualOnly: item.manualOnly, excluded: pool.exclude.includes(item.handle),
  sample: await capacity(item),
 })));
}
