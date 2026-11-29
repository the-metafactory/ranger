import { z } from "zod";
import {
 RemoteTestReceiptSchema, RemoteTestJobSchema, Sha256Schema, validateProfileManifest, validateRemoteTestJob, validateRemoteTestReceipt,
 type RemoteTestJob, type RemoteTestReceipt,
} from "./contract.ts";

export const WORKER_AGENTS = ["pi", "codex"] as const;
export const WORKER_IMAGE_TOOLS = ["bun", "git", "pi", "codex"] as const;
export const WORKER_IMAGE_DEFINITION = "ops/worker-image/Containerfile";
export const WORKER_USER = { uid: 10001, gid: 10001 } as const;

const AgentSchema = z.enum(WORKER_AGENTS);

export const WorkerJobSchema = z.object({
 version: z.literal(1),
 agent: AgentSchema,
 identity: RemoteTestJobSchema,
}).strict();

export const WorkerProfileSchema = z.object({
 version: z.literal(1),
 profileId: z.string(),
 profileDigest: Sha256Schema,
 lockDigest: Sha256Schema,
 imageDigest: Sha256Schema,
 platform: z.literal("linux-arm64"),
 agents: z.array(AgentSchema).min(1).max(WORKER_AGENTS.length).refine(agents => new Set(agents).size === agents.length),
 tools: z.array(z.enum(WORKER_IMAGE_TOOLS)).refine(tools => WORKER_IMAGE_TOOLS.every(tool => tools.includes(tool))),
}).strict();

export const WorkerReceiptSchema = z.object({
 version: z.literal(1),
 agent: AgentSchema,
 receipt: RemoteTestReceiptSchema,
}).strict();

export type WorkerJob = z.infer<typeof WorkerJobSchema>;
export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;
export type WorkerReceipt = z.infer<typeof WorkerReceiptSchema>;

function remoteProfile(profile: WorkerProfile) {
 const { profileId, profileDigest, lockDigest, imageDigest, platform } = profile;
 return validateProfileManifest({ version: 1, profileId, profileDigest, lockDigest, imageDigest, platform, commands: [["pi"]] });
}

export function validateWorkerProfile(input: unknown): WorkerProfile {
 const profile = WorkerProfileSchema.parse(input);
 remoteProfile(profile);
 return profile;
}

export function validateWorkerJob(input: unknown, operatorProfile: unknown): WorkerJob {
 const job = WorkerJobSchema.parse(input);
 const profile = validateWorkerProfile(operatorProfile);
 if (!profile.agents.includes(job.agent)) throw Error(`Worker profile does not offer agent: ${job.agent}`);
 validateRemoteTestJob(job.identity, remoteProfile(profile));
 return job;
}

export function workerReceipt(job: WorkerJob, receipt: RemoteTestReceipt): WorkerReceipt {
 return WorkerReceiptSchema.parse({ version: 1, agent: job.agent, receipt: validateRemoteTestReceipt(receipt, job.identity) });
}

export function validateWorkerReceipt(input: unknown, expectedJob: unknown): WorkerReceipt {
 const job = WorkerJobSchema.parse(expectedJob);
 const parsed = WorkerReceiptSchema.parse(input);
 if (parsed.agent !== job.agent) throw Error("Worker receipt agent does not match request");
 validateRemoteTestReceipt(parsed.receipt, job.identity);
 return parsed;
}

export type WorkerIdentity = Pick<RemoteTestJob, "commitDigest" | "treeDigest" | "imageDigest" | "lockDigest">;
export function workerReceiptIdentity(receipt: WorkerReceipt): WorkerIdentity {
 const { commitDigest, treeDigest, imageDigest, lockDigest } = receipt.receipt.identity;
 return { commitDigest, treeDigest, imageDigest, lockDigest };
}
