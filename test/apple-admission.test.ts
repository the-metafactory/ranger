import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appleAdmission, type AppleAdmissionDeps } from "../src/remote-test/apple-admission.ts";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { WorkerNotLaunched } from "../src/remote-test/worker-ledger.ts";

const urls = ["http://127.0.0.1:4001/health", "http://127.0.0.1:4002/ready"];
const vm = (pages = 172032) => 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ' + String(pages) + '.\nPages inactive: 500000.';
const host = { platform: "darwin", arch: "arm64", uid: 501, cores: 5, load: 1.5, vmStat: vm() };
function response(statusCode = 200, options = { complete: true, headers: { "content-length": "2" } } as { complete: boolean; headers: Record<string, string> }, body = "ok") {
 return Object.assign(new EventEmitter(), { statusCode, ...options, body });
}

function transport(reply: (url: URL) => ReturnType<typeof response>): AppleAdmissionDeps["request"] {
 return (url, options, callback) => {
  expect(options.agent).toBe(false);
  const result = reply(url);
  const request = new EventEmitter();
  return Object.assign(request, {
   end() {
    callback(result as unknown as IncomingMessage);
    result.emit("data", Buffer.from(result.body));
    result.emit("end");
   },
   destroy() { request.removeAllListeners(); },
  }) as unknown as ClientRequest;
 };
}
const deps: AppleAdmissionDeps = { now: () => 1000, readHost: () => host, request: transport(() => response()) };

test("Apple admission accepts complete HTTP replies from two real loopback routes", () => withSlot(async root => {
 const seen = new Set<string>();
 const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(input) {
  seen.add(new URL(input.url).pathname);
  return new Response("ok");
 } });
 try {
  const origin = server.url.origin;
  await appleAdmission(root, [origin + "/", origin + "/ready"], { ...deps, request });
  expect(seen).toEqual(new Set(["/", "/ready"]));
 } finally { await server.stop(true); }
}));

async function withSlot(run: (root: string) => Promise<void>) {
 const root = await realpath(await mkdtemp(join(tmpdir(), "apple-admission-")));
 try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function refuses(attempt: Promise<unknown>, reason = "unavailable") {
 const [outcome] = await Promise.allSettled([attempt]);
 if (outcome.status === "fulfilled") throw Error("Unexpected admission");
 expect(outcome.reason).toBeInstanceOf(WorkerNotLaunched);
 expect(outcome.reason.reason).toBe(reason);
}

test("Apple admission reports a bounded sample, leaving atomic reservation to the shared lane", () => withSlot(async root => {
 expect(await appleAdmission(root, urls, deps)).toEqual({ capacityValidUntil: 31000 });
 const owner = await acquireCapacity(root);
 expect(owner).not.toBeNull();
 try { await refuses(appleAdmission(root, urls, deps), "busy"); }
 finally { await owner?.release(); }
 await refuses(appleAdmission(join(root, "missing"), urls, deps));
 await refuses(appleAdmission("", urls, deps));
}));

test("Apple admission reserves a CPU and 128 MiB, using only complete Darwin free pages", () => withSlot(async root => {
 for (const invalid of [
  { cores: 4 }, { load: 2.1 }, { load: -1 }, { load: NaN }, { cores: Infinity },
  { vmStat: vm(172031) }, { vmStat: vm().replace("16384", "4096") }, { vmStat: vm() + "\nPages free: 172032." },
  { vmStat: vm().replace("Pages free:", "Pages purgeable:") }, { vmStat: vm(Number.MAX_SAFE_INTEGER) },
  { uid: 0 }, { uid: undefined }, { platform: "linux" }, { arch: "x64" },
 ]) await refuses(appleAdmission(root, urls, { ...deps, readHost: () => ({ ...host, ...invalid }) }));
 await refuses(appleAdmission(root, urls, { ...deps, readHost: () => { throw Error("collector unavailable"); } }));
}));

test("Apple admission rejects samples that expire during collection or appear from the future", () => withSlot(async root => {
 for (const end of [999, 31000, NaN]) {
  let start = true;
  await refuses(appleAdmission(root, urls, { ...deps, now: () => {
   if (!start) return end;
   start = false;
   return 1000;
  } }));
 }
}));

test("Apple admission requires two distinct plain HTTP loopback health checks before connecting", () => withSlot(async root => {
 let calls = 0;
 const guarded = { ...deps, request: transport(() => { calls++; return response(); }) };
 for (const endpoints of [
  [], [urls[0]], [...urls, urls[0]], [urls[0], urls[0]],
  ...["https://127.0.0.1:4002/ok", "http://localhost:4002/ok", "http://127.0.0.1:0/",
   "http://127.0.0.1:1234@example.com/", "http://127.1:4002/ok", "http://127.0.0.1:4002/ok?key=test",
   urls[1] + "#fragment", urls[1] + "\r\nX: test", urls[0] + "/../health"].map(url => [urls[0], url]),
 ]) await refuses(appleAdmission(root, endpoints, guarded));
 expect(calls).toBe(0);
}));

test("Apple admission checks both health endpoints afresh and refuses missing, failed or redirect responses", () => withSlot(async root => {
 const checks: string[] = [];
 for (const status of [200, 204, 302, 503]) {
  const admission = appleAdmission(root, urls, { ...deps, request: transport(url => {
   checks.push(url.href);
   return response(url.href === urls[0] ? 200 : status);
  }) });
  if (status === 200) await admission;
  else await refuses(admission);
 }
 expect(checks).toEqual([...urls, ...urls, ...urls, ...urls]);
 await refuses(appleAdmission(root, urls, { ...deps, request: () => { throw Error("unreachable"); } }));
}));

test("Apple admission rejects incomplete, oversized and truncated 200s but accepts complete chunked bodies", () => withSlot(async root => {
 const chunked = { "transfer-encoding": "chunked" };
 for (const result of [
  response(200, { complete: false, headers: chunked }),
  response(200, { complete: true, headers: { "content-length": "3" } }),
  response(200, { complete: true, headers: chunked }, "x".repeat(65537)),
 ]) await refuses(appleAdmission(root, urls, { ...deps, request: transport(() => result) }));
 await appleAdmission(root, urls, { ...deps, request: transport(() => response(200, { complete: true, headers: chunked })) });
}));
