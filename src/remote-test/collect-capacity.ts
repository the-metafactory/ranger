import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { appleMeasurements } from "./apple-admission.ts";
import { capacityDirectorySchema, capacityOccupied } from "./capacity.ts";
import { linuxResources } from "./linux-resources.ts";
import { readSavedWorkerEvidence } from "./private-io.ts";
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
 base.extend({ topology: z.literal("linux-shared"), sharedTestSlotVerified: z.literal(true) }).strict(),
]);

interface Collector {
 now(): number;
 apple(urls: readonly string[]): ReturnType<typeof appleMeasurements>;
 linux(): ReturnType<typeof linuxResources>;
}

export async function collectCapacity(file: string, deps: Collector = { now: Date.now, apple: appleMeasurements, linux: linuxResources }) {
 const proof = proofSchema.parse(await readSavedWorkerEvidence(file));
 const { observedAt, validUntil, capacityDirectory, hostId, executorId, repository, isolated, cleanupConfirmed } = proof;
 const start = deps.now();
 validateCapacityWindow(proof, start);
 const occupied = await capacityOccupied(capacityDirectory);
 const measured = proof.topology === "apple-worker-only"
  ? await deps.apple(proof.healthUrls) : { ...deps.linux(), healthy: proof.healthy };
 const available = !occupied && !await capacityOccupied(capacityDirectory);
 const latest = proofSchema.parse(await readSavedWorkerEvidence(file));
 validateCapacityWindow(proof, deps.now(), start);
 if (!isDeepStrictEqual(proof, latest)) throw Error("Capacity proof changed");
 return CapacityReadingSchema.parse({
  hostId, executorId, repository,
  sample: {
   observedAt, validUntil, isolated, cleanupConfirmed, healthy: proof.healthy && measured.healthy,
   freeCores: Math.max(0, measured.freeCores), freeMemoryBytes: Math.max(0, measured.freeMemoryBytes),
   available, testsIdle: proof.topology === "apple-worker-only" || available,
  },
 });
}
