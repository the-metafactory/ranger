import { isAbsolute } from "node:path";
import { z } from "zod";
import { PlacementSampleSchema, sampleRefusal } from "../../src/remote-test/placement.ts";
import { PLACEMENT_MAX_AGE_MS } from "../../src/remote-test/worker-request.ts";

export function appleProbeCapacity(input: unknown, now: number) {
 const { capacityDirectory, sample } = z.object({
  capacityDirectory: z.string().refine(isAbsolute), sample: PlacementSampleSchema,
 }).strict().parse(input);
 const reason = sampleRefusal(sample, now);
 if (reason) throw Error("Apple probe refused by placement policy: " + reason);
 return { capacityDirectory, capacityValidUntil: Math.min(sample.validUntil, sample.observedAt + PLACEMENT_MAX_AGE_MS) };
}
