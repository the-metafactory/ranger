import { execFileSync } from "node:child_process";
import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { availableParallelism, loadavg } from "node:os";
import { PlacementSampleSchema, sampleRefusal } from "./placement.ts";
import { capacityOccupied } from "./capacity.ts";
import { WorkerNotLaunched } from "./worker-ledger.ts";
import { PLACEMENT_MAX_AGE_MS } from "./worker-request.ts";

export interface AppleAdmissionDeps {
 now(): number;
 readHost(): { platform: string; arch: string; uid?: number; cores: number; load: number; vmStat: string };
 request(url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest;
}

function readHost() {
 if (Object.keys(process.env).some(key => /^(?:https?|all)_proxy$/i.test(key) && process.env[key])) throw Error("Proxy environment refused");
 const vmStat = execFileSync("/usr/bin/vm_stat", [], {
  encoding: "utf8", env: { LC_ALL: "C" }, timeout: 2000, maxBuffer: 8192, stdio: ["ignore", "pipe", "ignore"],
 });
 return { platform: process.platform, arch: process.arch, uid: process.geteuid?.(), cores: availableParallelism(), load: loadavg()[0], vmStat };
}

function resources(host: ReturnType<AppleAdmissionDeps["readHost"]>) {
 const { platform, arch, uid, cores, load, vmStat } = host;
 if (platform !== "darwin" || arch !== "arm64" || !uid || !Number.isSafeInteger(uid) || uid < 1 ||
  !Number.isSafeInteger(cores) || !Number.isFinite(load) || load < 0) throw Error("Unsupported Apple worker host");
 const lines = vmStat.split("\n");
 const free = lines.filter(line => line.startsWith("Pages free:"));
 const match = /^Pages free:\s+(\d+)\.$/.exec(free[0]);
 if (lines[0] !== "Mach Virtual Memory Statistics: (page size of 16384 bytes)" || free.length !== 1 || !match) {
  throw Error("Invalid Darwin memory reading");
 }
 const bytes = Number(match[1]) * 16384;
 if (!Number.isSafeInteger(bytes)) throw Error("Invalid Darwin page count");
 return { freeCores: cores - Math.ceil(load) - 1, freeMemoryBytes: bytes - 128 * 1024 ** 2 };
}

function endpoints(healthUrls: readonly string[]) {
 if (healthUrls.length !== 2 || healthUrls[0] === healthUrls[1]) throw Error("Two Apple health endpoints required");
 return healthUrls.map(raw => {
  const url = new URL(raw);
  if (raw.length > 1024 || url.href !== raw || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[\w./~-]*$/.test(raw)) {
   throw Error("Invalid Apple health endpoint");
  }
  return url;
 });
}

async function health(url: URL, deps: AppleAdmissionDeps) {
 let timer: ReturnType<typeof setTimeout> | undefined;
 let check: ClientRequest | undefined;
 try {
  return await new Promise<boolean>((resolve, reject) => {
   timer = setTimeout(() => { reject(Error("Apple health timeout")); }, 2000);
   check = deps.request(url, { agent: false, headers: { "Cache-Control": "no-cache", Connection: "close" } }, response => {
    let bytes = 0;
    response.once("error", reject);
    response.once("aborted", () => { reject(Error("Apple health check aborted")); });
    response.on("data", (chunk: Buffer) => {
     bytes += chunk.length;
     if (bytes > 65536) reject(Error("Oversized Apple health response"));
    });
    response.once("end", () => {
     const length = response.headers["content-length"];
     resolve(response.statusCode === 200 && response.complete && !response.destroyed && (length === undefined || String(bytes) === length));
    });
   });
   check.once("error", reject);
   check.end();
  });
 } finally {
  clearTimeout(timer);
  check?.destroy();
 }
}

export async function appleMeasurements(healthUrls: readonly string[], deps: AppleAdmissionDeps = { now: Date.now, readHost, request }) {
 const reading = resources(deps.readHost());
 const checks = await Promise.all(endpoints(healthUrls).map(url => health(url, deps)));
 return { ...reading, healthy: checks.every(Boolean) };
}

export async function appleAdmission(capacityDirectory: string, healthUrls: readonly string[], deps: AppleAdmissionDeps = { now: Date.now, readHost, request }) {
 try {
  const occupied = await capacityOccupied(capacityDirectory);
  if (occupied) throw new WorkerNotLaunched("Apple worker capacity busy", undefined, "busy");
  const observedAt = deps.now();
  const validUntil = observedAt + PLACEMENT_MAX_AGE_MS;
  const reading = await appleMeasurements(healthUrls, deps);
  const sample = PlacementSampleSchema.parse({
   observedAt, validUntil, ...reading,
   isolated: true, cleanupConfirmed: true, testsIdle: true, available: true,
  });
  const now = deps.now();
  if (!Number.isSafeInteger(now) || sampleRefusal(sample, now)) throw Error("Invalid Apple capacity sample");
  return { capacityValidUntil: validUntil };
 } catch (error) {
  if (error instanceof WorkerNotLaunched) throw error;
  throw new WorkerNotLaunched("Apple worker capacity unavailable", { cause: error }, "unavailable");
 }
}
