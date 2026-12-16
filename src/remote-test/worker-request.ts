import { z } from "zod";
import { isTrackedHead } from "../git-ops.ts";
import { COMMIT_EMAIL } from "../identity.ts";
import { RemoteTestJobSchema, RepositoryIdSchema, Sha256Schema } from "./contract.ts";
import { SSH_LIMITS, SshEndpointSchema } from "./ssh-protocol.ts";
import { WorkerTimeoutSchema } from "./worker-contract.ts";

const job = RemoteTestJobSchema.innerType().shape;
const workerCommit = job.commitDigest.length(40);
const authorField = z.string().min(1).max(256).refine(value =>
 value === value.trim() && !/[\p{Cc}<>]/u.test(value));

export const PLACEMENT_MAX_AGE_MS = 30_000;
export const WorkerRefusalSchema = z.enum(["busy", "expired", "policy", "unavailable"]);
export type WorkerRefusal = z.infer<typeof WorkerRefusalSchema>;

export const WorkerRequestSchema = z.object({
 version: z.literal(1),
 jobId: job.jobId,
 scopeId: Sha256Schema,
 generation: job.generation,
 executorId: SshEndpointSchema.shape.executorId,
 repository: RepositoryIdSchema,
 base: z.string().max(255).refine(name => name !== "HEAD" && isTrackedHead(`refs/heads/${name}`)),
 recordedBase: workerCommit,
 fetchedBaseTip: workerCommit.nullable(),
 author: z.object({
  name: authorField,
  email: authorField.refine(value => COMMIT_EMAIL.test(value)),
 }).strict(),
 sourceDigest: Sha256Schema,
 sourceBytes: z.number().int().positive().max(SSH_LIMITS.bundleBytes),
 prompt: z.string().max(SSH_LIMITS.headerBytes).refine(value => value.trim() !== "" && !value.includes("\0")),
 deadlineMs: job.deadline,
 acceptsBlockedReport: z.literal(true).optional(),
 requiresSharedSlot: z.literal(true).optional(),
 capacityProofDigest: Sha256Schema.optional(),
 capacityObservedAt: z.number().int().nonnegative().safe().optional(),
 capacityValidUntil: z.number().int().positive().safe().optional(),
}).strict().refine(r => r.requiresSharedSlot
 ? r.capacityValidUntil !== undefined && r.capacityObservedAt !== undefined && r.capacityValidUntil > r.capacityObservedAt &&
  r.capacityValidUntil - r.capacityObservedAt <= PLACEMENT_MAX_AGE_MS
 : r.capacityValidUntil === undefined && r.capacityObservedAt === undefined && r.capacityProofDigest === undefined, "Invalid shared slot policy")
 .refine(request => Buffer.byteLength(JSON.stringify(request)) + 1 <= SSH_LIMITS.headerBytes,
 "Worker request exceeds SSH header limit");
export type WorkerRequest = z.infer<typeof WorkerRequestSchema>;

export const WorkerSshTargetSchema = SshEndpointSchema.extend({
 repository: RepositoryIdSchema,
 timeoutSeconds: WorkerTimeoutSchema,
});
export type WorkerSshTarget = z.infer<typeof WorkerSshTargetSchema>;
