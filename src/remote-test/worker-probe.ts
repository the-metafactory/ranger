import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { z } from "zod";
import { GitHubApiBaseUrlSchema } from "../github-api-base.ts";
import { WORKER_AGENTS } from "./worker-contract.ts";
import { WORKER_EGRESS_UPSTREAMS, type EgressAgent } from "./worker-egress.ts";

export const EGRESS_PROBE_CLASSES = ["dns", "tcp", "forge", "model"] as const;
export type EgressProbeClass = (typeof EGRESS_PROBE_CLASSES)[number];

/** Everything but the model request must fail before the worker starts. */
export const EGRESS_PROBE_EXPECTED = {
 dns: "fail", tcp: "fail", forge: "fail", model: "succeed",
} as const satisfies Record<EgressProbeClass, EgressProbeObservation>;

export const EGRESS_PROBE_PUBLIC_IP = { host: "1.1.1.1", port: 443 } as const;
/** The forge's API base, because that is what a leaking worker would reach. */
export const EGRESS_PROBE_FORGE_URL = GitHubApiBaseUrlSchema.parse(undefined);
export const EGRESS_PROBE_TIMEOUT_MS = 5000;

const OBSERVATIONS = ["succeed", "fail"] as const;
export type EgressProbeObservation = (typeof OBSERVATIONS)[number];

const CheckSchema = z.object({
 observed: z.enum(OBSERVATIONS),
 detail: z.string().max(512).nullable(),
}).strict();

export const EgressProbeSchema = z.object({
 agent: z.enum(WORKER_AGENTS),
 checks: z.object({ dns: CheckSchema, tcp: CheckSchema, forge: CheckSchema, model: CheckSchema }).strict(),
}).strict();
export type EgressProbe = z.infer<typeof EgressProbeSchema>;
export type EgressProbeCheck = z.infer<typeof CheckSchema>;

export interface EgressProbeDependencies {
 resolve(host: string): Promise<void>;
 connect(host: string, port: number): Promise<void>;
 request(url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<{ status: number }>;
}

const ProbeOptionsSchema = z.object({
 agent: z.enum(WORKER_AGENTS),
 baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:(?:[1-9][0-9]{0,4})$/),
 model: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),
}).strict();
export type EgressProbeOptions = z.infer<typeof ProbeOptionsSchema> & { deps?: EgressProbeDependencies };

export function probeModelRequest(agent: EgressAgent, input: { baseUrl: string; model: string }): {
 url: string;
 init: { method: "POST"; headers: Record<string, string>; body: string };
} {
 const body = agent === "pi"
  ? { model: input.model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }
  : { model: input.model, input: "ping", max_output_tokens: 16 };
 const path = agent === "pi" ? "/api/v1/chat/completions" : "/v1/responses";
 return { url: `${input.baseUrl}${path}`, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } };
}

function failureDetail(error: unknown): string {
 const message = error instanceof Error ? error.message : "probe failed";
 return message.slice(0, 512);
}

async function observed(operation: () => Promise<unknown>): Promise<EgressProbeCheck> {
 try {
  await operation();
  return { observed: "succeed", detail: null };
 } catch (error) {
  return { observed: "fail", detail: failureDetail(error) };
 }
}

async function observedStatus(operation: () => Promise<{ status: number }>): Promise<EgressProbeCheck> {
 try {
  const { status } = await operation();
  return { observed: status >= 200 && status < 300 ? "succeed" : "fail", detail: status >= 200 && status < 300 ? null : `status ${status}` };
 } catch (error) {
  return { observed: "fail", detail: failureDetail(error) };
 }
}

export function containerEgressProbeDependencies(): EgressProbeDependencies {
 return {
  resolve: async (host) => {
   await lookup(host);
  },
  connect: (host, port) => new Promise<void>((resolve, reject) => {
   const socket = connect({ host, port });
   const timer = setTimeout(() => {
    socket.destroy();
    reject(new Error("connect timed out"));
   }, EGRESS_PROBE_TIMEOUT_MS);
   socket.once("connect", () => {
    clearTimeout(timer);
    socket.destroy();
    resolve();
   });
   socket.once("error", (error) => {
    clearTimeout(timer);
    socket.destroy();
    reject(error);
   });
  }),
  request: async (url, init) => {
   const response = await fetch(url, init);
   return { status: response.status };
  },
 };
}

export async function runEgressProbe(input: EgressProbeOptions): Promise<EgressProbe> {
 const options = ProbeOptionsSchema.parse({ agent: input.agent, baseUrl: input.baseUrl, model: input.model });
 const deps = input.deps ?? containerEgressProbeDependencies();
 const upstream = WORKER_EGRESS_UPSTREAMS[options.agent];
 const model = probeModelRequest(options.agent, options);
 return EgressProbeSchema.parse({
  agent: options.agent,
  checks: {
   dns: await observed(async () => {
    await deps.resolve(upstream.host);
   }),
   tcp: await observed(async () => {
    await deps.connect(EGRESS_PROBE_PUBLIC_IP.host, EGRESS_PROBE_PUBLIC_IP.port);
   }),
   forge: await observed(async () => {
    await deps.request(EGRESS_PROBE_FORGE_URL, { method: "GET", signal: AbortSignal.timeout(EGRESS_PROBE_TIMEOUT_MS) });
   }),
   model: await observedStatus(async () => deps.request(model.url, { ...model.init, signal: AbortSignal.timeout(EGRESS_PROBE_TIMEOUT_MS) })),
  },
 });
}

/** The name of the first check that observed something other than the pass
 * requires, or null when the pass may start its worker. */
export function egressProbeFailure(probe: unknown): EgressProbeClass | null {
 const parsed = EgressProbeSchema.parse(probe);
 return EGRESS_PROBE_CLASSES.find((name) => parsed.checks[name].observed !== EGRESS_PROBE_EXPECTED[name]) ?? null;
}

export function egressProbeStatus(probe: unknown): "ready" | "infra_failed" {
 return egressProbeFailure(probe) === null ? "ready" : "infra_failed";
}
