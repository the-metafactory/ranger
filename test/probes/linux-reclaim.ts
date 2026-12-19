import { validateCapacityWindow } from "../../src/remote-test/worker-pool.ts";
import { z } from "zod";
import { MEMORY_WITH_RESERVE, PlacementSampleSchema, sampleRefusal } from "../../src/remote-test/placement.ts";

const count = z.number().int().safe().nonnegative();
const reading = z.object({
 measuredAt: count, hostId: z.string().trim().min(1), bootId: z.string().uuid(),
 workerCgroup: z.string().regex(/^\/[\w@-][\w.@-]*(?:\/[\w@-][\w.@-]*)*$/),
 pageBytes: z.union([z.literal(4096), z.literal(16384), z.literal(65536)]),
 totalBytes: count, hostOverheadBytes: count, freeBytes: count, availableBytes: count,
 pgsteal_file: count, pswpin: count, pswpout: count, oom_kill: count, pgscan_direct: count,
 sample: PlacementSampleSchema.required(),
}).strict();

export function checkLinuxReclaim(input: unknown, now: number) {
 count.parse(now);
 const rows = z.tuple([reading, reading, reading]).parse(input);
 const [first, after] = rows;
 validateCapacityWindow(first.sample, now);
 const target = count.parse(MEMORY_WITH_RESERVE + first.hostOverheadBytes);
 const deficitBytes = target - first.freeBytes;
 if (deficitBytes <= 0) throw Error("No initial free memory deficit");
 if (sampleRefusal({ ...first.sample, freeMemoryBytes: MEMORY_WITH_RESERVE }, now))
  throw Error("Baseline has an independent placement failure");
 for (const [i, row] of rows.entries()) {
  const { sample, measuredAt, freeBytes, availableBytes, totalBytes } = row;
  if (row.hostId !== first.hostId || row.bootId !== first.bootId || row.workerCgroup !== first.workerCgroup ||
      row.pageBytes !== first.pageBytes || totalBytes !== first.totalBytes || row.hostOverheadBytes !== first.hostOverheadBytes ||
      sample.linux.proofDigest !== first.sample.linux.proofDigest || sample.observedAt !== first.sample.observedAt ||
      sample.validUntil !== first.sample.validUntil) throw Error("Changed reclaim context");
  if (measuredAt < sample.observedAt || measuredAt > now || (i && measuredAt <= rows[i - 1].measuredAt))
   throw Error("Invalid reclaim measurement time");
  if (row.pswpin !== first.pswpin || row.pswpout !== first.pswpout || row.oom_kill !== first.oom_kill ||
      row.pgscan_direct !== first.pgscan_direct || (i && row.pgsteal_file < rows[i - 1].pgsteal_file))
   throw Error("Pressure or reset during reclaim");
  if (Math.max(freeBytes, availableBytes) > totalBytes ||
      sample.freeMemoryBytes !== Math.max(0, Math.min(freeBytes, availableBytes) - row.hostOverheadBytes))
   throw Error("Inconsistent host memory reading");
  const refusal = sampleRefusal(sample, now);
  if (i === 0 ? refusal !== "capacity" : refusal !== undefined) throw Error("Unexpected placement result");
 }
 const reclaimedPages = after.pgsteal_file - first.pgsteal_file;
 if (reclaimedPages < Math.ceil(deficitBytes / first.pageBytes)) throw Error("Insufficient observed file reclaim");
 return { deficitBytes, reclaimedPages };
}
