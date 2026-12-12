import { validWorkerReport } from "../blocked-report.ts";
import { z } from "zod";
import { NameSchema, RemoteTestJobSchema, Sha256Schema } from "./contract.ts";
import { EgressAccountingSchema } from "./worker-contract.ts";

const Observation = z.number().int().nonnegative().safe().nullable();
export const WorkerPassMeasurementsSchema = z.object({
 startMs: Observation,
 cloneMs: Observation,
 dependencyMs: Observation,
 readinessMs: Observation.optional(),
 workerMs: Observation,
 returnMs: Observation,
 peakMemoryBytes: Observation,
}).strict();
export type WorkerPassMeasurements = z.infer<typeof WorkerPassMeasurementsSchema>;

const BindingSchema = RemoteTestJobSchema.innerType().pick({ jobId: true, generation: true }).extend({
 executorId: NameSchema,
 sourceDigest: Sha256Schema,
 requestDigest: Sha256Schema,
 returnDigest: Sha256Schema.nullable(),
}).strict();
export type WorkerPassBinding = z.infer<typeof BindingSchema>;

export const WorkerPassReceiptSchema = BindingSchema.extend({
 version: z.literal(1),
 blockedReport: z.string().refine(validWorkerReport).optional(),
 workerHead: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
 code: z.number().int().min(0).max(255),
 egress: EgressAccountingSchema,
 measurements: WorkerPassMeasurementsSchema,
 cleanupConfirmed: z.literal(true).optional(),
 cleanupAt: z.number().int().positive().safe().optional(),
}).strict().refine(r => !!r.cleanupConfirmed === (r.cleanupAt !== undefined), "Missing cleanup observation")
 .refine(receipt => receipt.blockedReport === undefined || (receipt.code === 0 && receipt.returnDigest === null), "Blocked passes require success without a bundle").refine(receipt => receipt.code !== 0 || receipt.workerHead !== null, {
 path: ["workerHead"], message: "A successful worker pass requires a head",
});
export type WorkerPassReceipt = z.infer<typeof WorkerPassReceiptSchema>;

export function validateWorkerPassReceipt(input: unknown, expected: WorkerPassBinding): WorkerPassReceipt {
 const receipt = WorkerPassReceiptSchema.parse(input);
 const binding = BindingSchema.parse(expected);
 for (const field of BindingSchema.keyof().options) {
  if (receipt[field] !== binding[field]) throw Error(`Worker pass receipt mismatch: ${field}`);
 }
 return receipt;
}
