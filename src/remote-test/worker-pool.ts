import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { PlacementHandleSchema } from "./placement-intent.ts";
import { PlacementCandidateSchema, PlacementSampleSchema, type PlacementCandidate } from "./placement.ts";
import { readSavedWorkerEvidence } from "./private-io.ts";
import { workerBundleDigest } from "./worker-ledger.ts";
import { PLACEMENT_MAX_AGE_MS, WorkerSshTargetSchema } from "./worker-request.ts";

const canonical = z.string().max(4096).refine(path => isAbsolute(path) && resolve(path) === path && !/[\0\r\n]/.test(path));
const local = WorkerSshTargetSchema.pick({ executorId: true, repository: true, timeoutSeconds: true }).extend({
 transport: z.literal("unix"),
 socketPath: canonical.refine(path => Buffer.byteLength(path) <= 103),
 receiverUid: z.number().int().positive().max(0xfffffffe),
 connector: canonical,
 connectorSha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export const WorkerEndpointSchema = z.union([WorkerSshTargetSchema, local]);
export type WorkerEndpoint = z.infer<typeof WorkerEndpointSchema>;

const member = PlacementCandidateSchema.pick({ handle: true, alias: true, hostId: true }).extend({
 endpoint: WorkerEndpointSchema,
 capacityKind: z.literal("apple").optional(),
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
  ids(t => t.hostId) && ids(t => t.endpoint.executorId) && ids(t => "transport" in t.endpoint ? ":unix" : t.endpoint.target.replace(/^.*@/, "").toLowerCase());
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

export const CapacityReadingSchema = PlacementCandidateSchema.pick({ executorId: true, hostId: true, repository: true }).extend({
 sample: PlacementSampleSchema,
}).strict();

export function validateCapacityWindow({ observedAt, validUntil }: Pick<z.infer<typeof PlacementSampleSchema>, "observedAt" | "validUntil">, now: number, earliest = observedAt) {
 if (!Number.isSafeInteger(now) || observedAt > now || earliest > now || now >= validUntil || validUntil - observedAt > PLACEMENT_MAX_AGE_MS) {
  throw Error("Invalid capacity proof window");
 }
}

export function matchesIdentity(reading: z.infer<typeof CapacityReadingSchema>, { endpoint, hostId }: z.infer<typeof member>) {
 return reading.executorId === endpoint.executorId && reading.hostId === hostId && reading.repository === endpoint.repository;
}

export function matchesCapacity(reading: z.infer<typeof CapacityReadingSchema>, target: z.infer<typeof member>) {
 const apple = "transport" in target.endpoint || target.capacityKind === "apple";
 return matchesIdentity(reading, target) && apple === (reading.sample.linux === undefined);
}

async function capacity(target: z.infer<typeof member>) {
 try {
  const result = CapacityReadingSchema.safeParse(await readSavedWorkerEvidence(target.capacityFile));
  if (result.success && matchesCapacity(result.data, target)) {
   const { observedAt, validUntil } = result.data.sample;
   if (validUntil > observedAt && validUntil - observedAt <= PLACEMENT_MAX_AGE_MS) return result.data.sample;
  }
 } catch (error) {
  if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
 }
}

export function endpointDigest(endpoint: WorkerEndpoint) {
 if ("transport" in endpoint) {
  const { socketPath, receiverUid, connector, connectorSha256 } = endpoint;
  return workerBundleDigest(Buffer.from(JSON.stringify(["unix", socketPath, receiverUid, connector, connectorSha256])));
 }
 const { target, remoteCli, remoteConfig } = endpoint;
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
