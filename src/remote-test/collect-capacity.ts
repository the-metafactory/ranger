import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { appleMeasurements } from "./apple-admission.ts";
import { capacityDirectorySchema, capacityOccupied } from "./capacity.ts";
import { GUARDED_HOST_MEMORY, measureLinuxResources, type linuxResources, type LinuxResourcePolicy } from "./linux-resources.ts";
import { sampleRefusal } from "./placement.ts";
import { readSavedWorkerEvidence } from "./private-io.ts";
import { workerBundleDigest } from "./worker-ledger.ts";
import { CapacityReadingSchema, validateCapacityWindow } from "./worker-pool.ts";

const base = CapacityReadingSchema.omit({ sample: true }).extend({
 capacityDirectory: capacityDirectorySchema,
 ...CapacityReadingSchema.shape.sample.pick({
  observedAt: true, validUntil: true, healthy: true, isolated: true, cleanupConfirmed: true,
 }).shape,
});
const proofSchema = z.discriminatedUnion("topology", [
 base.extend({
  topology: z.literal("apple-worker-only"), remoteTestsDisabled: z.literal(true),
  healthUrls: z.tuple([z.string(), z.string()]),
 }).strict(),
 base.extend({
  topology: z.literal("linux-shared"), sharedTestSlotVerified: z.literal(true),
  worker: z.object({
   hostMemoryPolicy: z.literal(GUARDED_HOST_MEMORY).optional(),
   workerCgroup: z.string().min(2).max(4096), hierarchyVerified: z.literal(true), limitsVerified: z.literal(true),
   hostOverheadBytes: z.number().int().safe().nonnegative(), workerOverheadBytes: z.number().int().safe().nonnegative(),
   workerBusyCores: z.number().finite().nonnegative(),
  }).strict().refine(w => w.workerOverheadBytes <= w.hostOverheadBytes),
 }).strict(),
]);

interface Collector {
 now(): number;
 apple(urls: readonly string[]): ReturnType<typeof appleMeasurements>;
 linux(policy: LinuxResourcePolicy): ReturnType<typeof linuxResources> | ReturnType<typeof measureLinuxResources>;
}

const defaults: Collector = { now: Date.now, apple: appleMeasurements, linux: measureLinuxResources };

export interface LinuxAdmission {
 proofDigest: string;
 hostId: string;
 executorId: string;
 repository: string;
 capacityDirectory: string;
 observedAt: number;
 validUntil: number;
}

export function collectCapacity(file: string, deps: Collector = defaults) {
 return measure(file, deps);
}

export async function verifyLinuxAdmission(file: string, held: LinuxAdmission, deps: Collector = defaults) {
 const { sample } = await measure(file, deps, held);
 if (!sample.linux || sampleRefusal(sample, deps.now())) throw Error("Linux worker unavailable");
}

async function measure(file: string, deps: Collector, held?: LinuxAdmission) {
 const proof = proofSchema.parse(await readSavedWorkerEvidence(file));
 const { observedAt, validUntil, capacityDirectory, hostId, executorId, repository, isolated, cleanupConfirmed } = proof;
 const start = deps.now();
 validateCapacityWindow(proof, start);
 const proofDigest = workerBundleDigest(Buffer.from(JSON.stringify(proof)));
 if (held && (proof.topology !== "linux-shared" || !isDeepStrictEqual(held, {
  hostId, executorId, repository, capacityDirectory, observedAt, validUntil, proofDigest,
 }))) throw Error("Linux capacity evidence mismatch");
 const before = await capacityOccupied(capacityDirectory);
 const measured = proof.topology === "apple-worker-only" ? await deps.apple(proof.healthUrls) : await deps.linux(proof.worker);
 const after = await capacityOccupied(capacityDirectory);
 const available = before === !!held && after === !!held;
 const latest = proofSchema.parse(await readSavedWorkerEvidence(file));
 validateCapacityWindow(proof, deps.now(), start);
 if (!isDeepStrictEqual(proof, latest)) throw Error("Capacity proof changed");
 return CapacityReadingSchema.parse({
  hostId, executorId, repository,
  sample: {
   observedAt, validUntil, isolated, cleanupConfirmed, healthy: proof.healthy && (!("healthy" in measured) || measured.healthy),
   ...("workerFreeCores" in measured && { linux: {
    proofDigest, workerFreeCores: measured.workerFreeCores, workerFreeMemoryBytes: measured.workerFreeMemoryBytes,
   } }),
   freeCores: Math.max(0, measured.freeCores), freeMemoryBytes: Math.max(0, measured.freeMemoryBytes),
   available, testsIdle: proof.topology === "apple-worker-only" || available,
  },
 });
}
