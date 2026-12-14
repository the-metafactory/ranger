import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { privateDirectory, syncDirectory } from "./artifacts.ts";
import { privateOperatorPath } from "./baseline.ts";
import { readSavedWorkerEvidence, saveJob } from "./private-io.ts";
import { CapacityReadingSchema, matchesCapacity, readWorkerConfig, validateCapacityWindow, type WorkerPool } from "./worker-pool.ts";

async function receive(input: AsyncIterable<Uint8Array>) {
 const body = Buffer.alloc(8192);
 const stream = input[Symbol.asyncIterator]();
 let length = 0;
 let timer: ReturnType<typeof setTimeout> | undefined;
 const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(Error("Capacity input timeout")); }, 2000); });
 try {
  for (;;) {
   const next = await Promise.race([stream.next(), expired]);
   if (next.done) break;
   if (!next.value.byteLength || length + next.value.byteLength > body.length) throw Error("Invalid capacity input size");
   body.set(next.value, length);
   length += next.value.byteLength;
  }
 } finally { clearTimeout(timer); }
 return CapacityReadingSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, length))));
}

async function destination(poolFile: string, pool: WorkerPool, target: WorkerPool["targets"][number]) {
 const path = target.capacityFile;
 if (await privateOperatorPath(path) !== path) throw Error("Noncanonical capacity file");
 await privateDirectory(dirname(path));
 const reserved = [poolFile];
 for (const member of pool.targets) {
  if (member !== target) reserved.push(member.capacityFile);
  if ("transport" in member.endpoint) reserved.push(member.endpoint.connector, member.endpoint.socketPath);
 }
 const key = (name: string) => resolve(name).normalize("NFD").toLowerCase();
 for (const name of reserved) {
  if (key(name) === key(path)) throw Error("Conflicting capacity file");
  try {
   if (key(await privateOperatorPath(name)) === key(path) || (await lstat(name)).isSymbolicLink()) throw Error("Aliased worker path");
  } catch (error) {
   if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
 }
 return path;
}

async function previous(path: string) {
 try {
  return CapacityReadingSchema.parse(await readSavedWorkerEvidence(path));
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
 }
}

export async function importCapacity(poolFile: string, handle: string, input: AsyncIterable<Uint8Array>, now: () => number = Date.now): Promise<void> {
 const pool = await readWorkerConfig(poolFile);
 if (!("targets" in pool)) throw Error("Expected a worker pool");
 const target = pool.targets.find(member => member.handle === handle);
 if (!target) throw Error("Unknown worker handle");
 const reading = await receive(input);
 if (!matchesCapacity(reading, target)) throw Error("Capacity identity mismatch");
 const start = now();
 validateCapacityWindow(reading.sample, start);
 const path = await destination(poolFile, pool, target);
 const lock = path + ".capacity-import";
 await mkdir(lock, { mode: 0o700 });
 try {
  const saved = await previous(path);
  if (saved && (!matchesCapacity(saved, target) || reading.sample.observedAt <= saved.sample.observedAt)) throw Error("Conflicting or replayed capacity reading");
  const pending = join(lock, "pending");
  await saveJob(pending, reading);
  if (!isDeepStrictEqual(pool, await readWorkerConfig(poolFile))) throw Error("Worker pool changed");
  validateCapacityWindow(reading.sample, now(), start);
  await rename(pending, path);
  await syncDirectory(dirname(path));
 } finally { await rm(lock, { recursive: true }); }
}
