import { z } from "zod";
import {
 RemoteTestReceiptSchema, RemoteTestJobSchema, Sha256Schema, validateProfileManifest, validateRemoteTestJob, validateRemoteTestReceipt,
 type RemoteTestJob, type RemoteTestReceipt,
} from "./contract.ts";
import { EXACT_PACKAGE } from "./package-spec.ts";

export const WORKER_AGENTS = ["pi", "codex"] as const;
export const WORKER_IMAGE_TOOLS = ["bun", "git", "pi", "codex"] as const;
export const WORKER_IMAGE_DEFINITION = "ops/worker-image/Containerfile";
export const WORKER_USER = { uid: 10001, gid: 10001 } as const;
export const OpenAIProjectIdSchema = z.string().min(6).max(256).regex(/^proj_[a-zA-Z0-9_-]+$/);

export const WorkerTimeoutSchema = z.number().int().min(60).max(7200).default(3600);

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

/** The only egress a bounded worker pass has: one upstream host, what the proxy
 * forwarded and what it refused. */
export const EgressAccountingSchema = z.object({
 upstreamHost: z.string().min(1).max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
 requests: z.number().int().nonnegative().safe(),
 bytes: z.number().int().nonnegative().safe(),
 refused: z.number().int().nonnegative().safe(),
}).strict();
export type EgressAccounting = z.infer<typeof EgressAccountingSchema>;

export const WorkerReceiptSchema = z.object({
 version: z.literal(1),
 agent: AgentSchema,
 egress: EgressAccountingSchema.optional(),
 receipt: RemoteTestReceiptSchema,
}).strict();

export type WorkerJob = z.infer<typeof WorkerJobSchema>;
export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;
export type WorkerReceipt = z.infer<typeof WorkerReceiptSchema>;

export const workerProfileId = (profileId: string, agent: WorkerJob["agent"]) => `${profileId}-${agent}`;
const boundToAgent = (identity: RemoteTestJob, agent: WorkerJob["agent"]) => {
 if (!identity.profileId.endsWith(`-${agent}`)) throw Error(`Worker identity profileId is not bound to agent: ${agent}`);
};

function remoteProfile(profile: WorkerProfile, agent: WorkerJob["agent"]) {
 const { profileId: baseId, profileDigest, lockDigest, imageDigest, platform } = profile;
 const profileId = workerProfileId(baseId, agent);
 return validateProfileManifest({ version: 1, profileId, profileDigest, lockDigest, imageDigest, platform, commands: [[agent]] });
}

export function validateWorkerProfile(input: unknown): WorkerProfile {
 const profile = WorkerProfileSchema.parse(input);
 for (const agent of profile.agents) remoteProfile(profile, agent);
 return profile;
}

export function validateWorkerJob(input: unknown, operatorProfile: unknown): WorkerJob {
 const job = WorkerJobSchema.parse(input);
 const profile = validateWorkerProfile(operatorProfile);
 if (!profile.agents.includes(job.agent)) throw Error(`Worker profile does not offer agent: ${job.agent}`);
 validateRemoteTestJob(job.identity, remoteProfile(profile, job.agent));
 return job;
}

export const workerReceipt = (job: WorkerJob, receipt: RemoteTestReceipt, egress?: EgressAccounting): WorkerReceipt =>
 validateWorkerReceipt({ version: 1, agent: job.agent, ...(egress === undefined ? {} : { egress }), receipt }, job);

export function validateWorkerReceipt(input: unknown, expectedJob: unknown): WorkerReceipt {
 const job = WorkerJobSchema.parse(expectedJob);
 const parsed = WorkerReceiptSchema.parse(input);
 if (parsed.agent !== job.agent) throw Error("Worker receipt agent does not match request");
 boundToAgent(parsed.receipt.identity, parsed.agent);
 boundToAgent(job.identity, job.agent);
 validateRemoteTestReceipt(parsed.receipt, job.identity);
 return parsed;
}

export type WorkerIdentity = Pick<RemoteTestJob, "commitDigest" | "treeDigest" | "imageDigest" | "lockDigest">;
export function workerReceiptIdentity(receipt: WorkerReceipt): WorkerIdentity {
 const { commitDigest, treeDigest, imageDigest, lockDigest } = receipt.receipt.identity;
 return { commitDigest, treeDigest, imageDigest, lockDigest };
}

const DIGEST_PINNED_IMAGE = /^[a-z0-9][a-z0-9./_:-]*@sha256:[0-9a-f]{64}$/;

export const WorkerBuildArgsSchema = z.object({
 BASE_IMAGE: z.string().regex(DIGEST_PINNED_IMAGE, "BASE_IMAGE must be pinned by sha256 digest"),
 BUN_VERSION: z.literal("1.3.14"),
 PI_PACKAGE: z.string().regex(EXACT_PACKAGE, "PI_PACKAGE must name an exact version"),
 CODEX_PACKAGE: z.string().regex(EXACT_PACKAGE, "CODEX_PACKAGE must name an exact version"),
}).strict();

export type WorkerBuildArgs = z.infer<typeof WorkerBuildArgsSchema>;
export const validateWorkerBuildArgs = (input: unknown): WorkerBuildArgs => WorkerBuildArgsSchema.parse(input);
