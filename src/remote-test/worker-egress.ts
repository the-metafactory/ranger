import { chmod, lstat, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { WORKER_AGENTS, EgressAccountingSchema, OpenAIProjectIdSchema, type EgressAccounting } from "./worker-contract.ts";

export type EgressAgent = (typeof WORKER_AGENTS)[number];

/** One upstream per substrate, and only that host's API path prefixes. */
export const WORKER_EGRESS_UPSTREAMS = {
 pi: { host: "openrouter.ai", origin: "https://openrouter.ai", pathPrefixes: ["/api/v1/"] },
 codex: { host: "api.openai.com", origin: "https://api.openai.com", pathPrefixes: ["/v1/"] },
} as const;

export const EGRESS_CEILINGS = { requests: 2000, bytes: 268_435_456 } as const;

export type EgressRefusalReason = "host" | "path" | "requests" | "bytes";
export interface EgressRefusal { status: 403 | 413 | 429; reason: EgressRefusalReason }

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const WorkerCredentialSchema = z.string().min(1).max(4096).regex(/^[!-~]+$/);

const SocketPathSchema = z.string().min(1).max(4096)
 .refine((path) => isAbsolute(path) && !path.includes("\0") && !/[\n\r]/.test(path));

function refusedDial(value: string): boolean {
 try {
  const url = new URL(value);
  return !((url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && url.search === "" && url.hash === ""
   && url.username === "" && url.password === "");
 } catch { return true; }
}

const CommonOptionsSchema = z.object({
 socketPath: SocketPathSchema,
 credential: WorkerCredentialSchema,
 maxRequests: z.number().int().positive().safe().default(EGRESS_CEILINGS.requests),
 maxBytes: z.number().int().positive().safe().default(EGRESS_CEILINGS.bytes),
 dial: z.string().max(512).refine((value) => !refusedDial(value), { message: "Expected http://host[:port] or https://host[:port]" }).optional(),
}).strict();
const OptionsSchema = z.discriminatedUnion("agent", [
 CommonOptionsSchema.extend({ agent: z.literal("pi") }).strict(),
 CommonOptionsSchema.extend({ agent: z.literal("codex"), projectId: OpenAIProjectIdSchema }).strict(),
]);
export type WorkerEgressOptions = z.infer<typeof OptionsSchema>;

export interface WorkerEgress {
 socketPath: string;
 accounting(): EgressAccounting;
 close(): Promise<void>;
}

type DecodedPath = { readable: true; path: string } | { readable: false };

function decodedPath(pathname: string): DecodedPath {
 try {
  return { readable: true, path: decodeURIComponent(pathname) };
 } catch {
  return { readable: false };
 }
}

/** A path outside the upstream's API prefixes, or one that cannot be read as a
 * single path, is refused instead of forwarded. */
export function egressPathRefused(agent: EgressAgent, pathname: string): boolean {
 const decoded = decodedPath(pathname);
 if (!decoded.readable) return true;
 if (decoded.path.includes("..") || decoded.path.includes("\\") || decoded.path.includes("\0")) return true;
 return !WORKER_EGRESS_UPSTREAMS[agent].pathPrefixes.some((prefix) => decoded.path.startsWith(prefix));
}

/** The bridge talks to the proxy over loopback; every other authority names a
 * host the pass may not reach. */
export function egressHostRefused(agent: EgressAgent, hostname: string): boolean {
 return !LOOPBACK_HOSTS.has(hostname) && hostname !== WORKER_EGRESS_UPSTREAMS[agent].host;
}

export function egressCeilingRefusal(input: {
 requests: number; bytes: number; requestBytes: number; maxRequests: number; maxBytes: number;
}): EgressRefusal | null {
 if (input.requests >= input.maxRequests) return { status: 429, reason: "requests" };
 if (input.bytes >= input.maxBytes || input.bytes + input.requestBytes > input.maxBytes) return { status: 413, reason: "bytes" };
 return null;
}

const HOP_BY_HOP_HEADERS = [
 "connection", "content-length", "keep-alive", "proxy-authorization", "proxy-connection",
 "te", "trailer", "transfer-encoding", "upgrade",
];
const REFUSED_REQUEST_HEADERS = new Set([...HOP_BY_HOP_HEADERS, "authorization", "x-api-key", "host", "openai-project", "openai-organization"]);
const REFUSED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding"];
const SOCKET_MODE = 0o666;

function upstreamHeaders(request: Request, options: WorkerEgressOptions): Headers {
 const headers = new Headers();
 for (const [name, value] of request.headers) {
  if (!REFUSED_REQUEST_HEADERS.has(name.toLowerCase())) headers.set(name, value);
 }
 headers.set("authorization", `Bearer ${options.credential}`);
 if (options.agent === "codex") headers.set("openai-project", options.projectId);
 return headers;
}

function clientHeaders(response: Response): Headers {
 const headers = new Headers(response.headers);
 for (const name of REFUSED_RESPONSE_HEADERS) headers.delete(name);
 return headers;
}

function refusalResponse(refusal: EgressRefusal): Response {
 return Response.json({ error: "ranger_egress_refused", reason: refusal.reason }, { status: refusal.status });
}

async function requirePrivateDirectory(socketPath: string): Promise<void> {
 const directory = await lstat(dirname(socketPath));
 const uid = process.getuid?.();
 const privateDirectory = uid !== undefined && directory.isDirectory() && directory.uid === uid && (directory.mode & 0o077) === 0;
 if (!privateDirectory) throw Error("Egress socket must sit in an operator-owned directory with mode 0700");
}

async function prepareSocket(socketPath: string): Promise<void> {
 await requirePrivateDirectory(socketPath);
 let existing;
 try {
  existing = await lstat(socketPath);
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return;
 }
 if (!existing.isSocket()) throw Error("Egress socket path exists and is not a socket");
 await rm(socketPath, { force: true });
}

async function countedResponse(response: Response, stats: { bytes: number; refused: number }, maxBytes: number): Promise<Response> {
 const init = { status: response.status, headers: clientHeaders(response) };
 if (response.body === null) return new Response(null, init);
 const reader = response.body.getReader();
 const read = async (): Promise<Bun.ReadableStreamDefaultReadResult<Uint8Array>> => {
  const chunk = await reader.read();
  if (chunk.done) return { done: true, value: undefined };
  const value: unknown = chunk.value;
  if (!(value instanceof Uint8Array)) throw Error("Expected upstream response bytes");
  stats.bytes += value.byteLength;
  return { done: false, value };
 };
 const refuse = async () => {
  stats.refused += 1;
  await reader.cancel();
 };
 const first = await read();
 if (stats.bytes > maxBytes) {
  await refuse();
  return refusalResponse({ status: 413, reason: "bytes" });
 }
 const body = new ReadableStream<Uint8Array>({
  start(controller) {
   if (first.done) controller.close();
   else controller.enqueue(first.value);
  },
  async pull(controller) {
   const chunk = await read();
   if (chunk.done) controller.close();
   else if (stats.bytes > maxBytes) {
    await refuse();
    controller.error(new Error("Egress byte ceiling exceeded"));
   } else controller.enqueue(chunk.value);
  },
  cancel: (reason) => reader.cancel(reason),
 });
 return new Response(body, init);
}

/** The operator's proxy is the only holder of the model credential, so the
 * container's base URL is a plain HTTP loopback bridge to this socket. */
export async function startWorkerEgress(input: unknown): Promise<WorkerEgress> {
 const options = OptionsSchema.parse(input);
 const upstream = WORKER_EGRESS_UPSTREAMS[options.agent];
 const dial = (options.dial ?? upstream.origin).replace(/\/$/, "");
 const limits = { maxRequests: options.maxRequests, maxBytes: options.maxBytes };
 const stats = { requests: 0, bytes: 0, refused: 0 };
 await prepareSocket(options.socketPath);
 const server = Bun.serve({
  unix: options.socketPath,
  maxRequestBodySize: options.maxBytes,
  fetch: async (request) => {
   const url = new URL(request.url);
   if (egressHostRefused(options.agent, url.hostname)) {
    stats.refused += 1;
    return refusalResponse({ status: 403, reason: "host" });
   }
   if (egressPathRefused(options.agent, url.pathname)) {
    stats.refused += 1;
    return refusalResponse({ status: 403, reason: "path" });
   }
   const passable = request.method === "GET" || request.method === "HEAD";
   const declared = Number(request.headers.get("content-length") ?? 0);
   const refusal = egressCeilingRefusal({ ...stats, ...limits, requestBytes: Number.isSafeInteger(declared) ? declared : 0 });
   if (refusal !== null) {
    stats.refused += 1;
    return refusalResponse(refusal);
   }
   const body = passable ? undefined : new Uint8Array(await request.arrayBuffer());
   const carried = egressCeilingRefusal({ ...stats, ...limits, requestBytes: body?.byteLength ?? 0 });
   if (carried !== null) {
    stats.refused += 1;
    return refusalResponse(carried);
   }
   stats.requests += 1;
   stats.bytes += body?.byteLength ?? 0;
   let response: Response;
   try {
    response = await fetch(`${dial}${url.pathname}${url.search}`, {
     method: request.method,
     headers: upstreamHeaders(request, options),
     body,
     redirect: "manual",
    });
   } catch {
    return Response.json({ error: "ranger_egress_upstream" }, { status: 502 });
   }
   return countedResponse(response, stats, options.maxBytes);
  },
 });
 await chmod(options.socketPath, SOCKET_MODE);
 return {
  socketPath: options.socketPath,
  accounting: () => EgressAccountingSchema.parse({ upstreamHost: upstream.host, requests: stats.requests, bytes: stats.bytes, refused: stats.refused }),
  close: async () => {
   await server.stop(true);
   await rm(options.socketPath, { force: true });
  },
 };
}

export const BRIDGE_READY_MARKER = "ranger_egress_bridge_ready";

const BridgeOptionsSchema = z.object({ socketPath: SocketPathSchema, port: z.number().int().min(0).max(65535) }).strict();
/** The in-container half: a Bun program listening on loopback that forwards
 * every request over the bind-mounted socket. It holds no credential. */
export function bridgeProgram(input: unknown): string {
 const options = BridgeOptionsSchema.parse(input);
 return `const dropped = new Set(${JSON.stringify(HOP_BY_HOP_HEADERS)});
const rewritten = ${JSON.stringify(REFUSED_RESPONSE_HEADERS)};
const listener = Bun.serve({ hostname: "127.0.0.1", port: ${options.port}, idleTimeout: 0, fetch: async (request) => {
 const headers = new Headers();
 for (const [name, value] of request.headers) if (!dropped.has(name.toLowerCase())) headers.set(name, value);
 const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
 const response = await fetch(request.url, { method: request.method, headers, body, redirect: "manual", unix: ${JSON.stringify(options.socketPath)} });
 const outbound = new Headers(response.headers);
 for (const name of rewritten) outbound.delete(name);
 return new Response(response.body, { status: response.status, headers: outbound });
}});
console.log(${JSON.stringify(BRIDGE_READY_MARKER)} + " " + listener.port);
`;
}

export function bridgeModelBaseUrl(port: number): string {
 return `http://127.0.0.1:${z.number().int().min(1).max(65535).parse(port)}`;
}
