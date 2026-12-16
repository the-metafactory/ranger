import { afterEach, expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importCapacity } from "../src/remote-test/capacity-import.ts";
import { sampleRefusal } from "../src/remote-test/placement.ts";
import { CapacityReadingSchema, poolCandidates, readWorkerConfig } from "../src/remote-test/worker-pool.ts";
import { workerPool } from "./worker-pool.ts";

const roots: string[] = [];
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });

async function* pipe(bytes: Buffer) {
 yield bytes.subarray(0, 17);
 yield bytes.subarray(17);
}

async function fixture() {
 const root = await realpath(await mkdtemp(join(tmpdir(), "capacity-import-")));
 roots.push(root);
 const pool = await workerPool(root, "github:github.com/example/demo", async () => { throw Error("Unexpected launch"); });
 const { capacityFile: path, handle } = pool.targets[0];
 const original = CapacityReadingSchema.parse(JSON.parse(await readFile(path, "utf8")));
 const now = original.sample.observedAt + 2000;
 const value = { ...original, sample: { ...original.sample, observedAt: now - 1000, validUntil: now + 18000 } };
 const bytes = Buffer.from(JSON.stringify(value) + "\n");
 const send = (data: unknown = value) => importCapacity(pool.configFile, handle, pipe(Buffer.from(JSON.stringify(data))), () => now);
 const read = async () => CapacityReadingSchema.parse(JSON.parse(await readFile(path, "utf8")));
 return { ...pool, root, path, now, handle, original, value, bytes, send, read };
}

test("an exact member receives a private fresh reading without extending its lifetime", async () => {
 const f = await fixture();
 await unlink(f.path);
 await f.send();
 expect(await f.read()).toEqual(f.value);
 expect((await stat(f.path)).mode & 0o777).toBe(0o600);
 const config = await readWorkerConfig(f.configFile);
 if (!("targets" in config)) throw Error("Expected pool");
 const [member] = await poolCandidates(config, f.now);
 expect(member.sample).toEqual(f.value.sample);
 expect(sampleRefusal(member.sample, f.value.sample.validUntil)).toBe("stale");
});

test("Linux pools refuse host-only input on disk and import, allowing a newer complete replacement", async () => {
 const f = await fixture();
 const legacy = { ...f.value, sample: { ...f.value.sample, linux: undefined } };
 await expect(f.send(legacy)).rejects.toThrow();
 await writeFile(f.path, JSON.stringify({ ...legacy, sample: { ...legacy.sample, observedAt: f.now - 1500 } }));
 const pool = await readWorkerConfig(f.configFile);
 if (!("targets" in pool)) throw Error("Expected pool");
 expect((await poolCandidates(pool, f.now))[0].sample).toBeUndefined();
 await f.send();
 expect((await poolCandidates(pool, f.now))[0].sample).toEqual(f.value.sample);
 await writeFile(f.path, JSON.stringify({ ...f.value, sample: { ...f.value.sample, validUntil: f.now + 30000 } }));
 expect((await poolCandidates(pool, f.now))[0].sample).toBeUndefined();
});

test("an explicitly configured Apple SSH member requires host-only readings", async () => {
 const f = await fixture();
 await f.configure({ targets: [{ ...f.targets[0], capacityKind: "apple" }] });
 await expect(f.send()).rejects.toThrow();
 await f.send({ ...f.value, sample: { ...f.value.sample, linux: undefined } });
 expect((await f.read()).sample.linux).toBeUndefined();
});

test("a newer refusal replaces readiness atomically and older or repeated readings cannot restore it", async () => {
 const f = await fixture();
 const before = await stat(f.path);
 const busy = { ...f.value, sample: { ...f.value.sample, testsIdle: false } };
 await f.send(busy);
 expect((await stat(f.path)).ino).not.toBe(before.ino);
 await expect(f.send(f.original)).rejects.toThrow();
 await expect(f.send()).rejects.toThrow();
 expect(await f.read()).toEqual(busy);
 const low = { ...f.value, sample: { ...f.value.sample, freeCores: 0, observedAt: f.now } };
 await f.send(low);
 expect(sampleRefusal((await f.read()).sample, f.now)).toBe("capacity");
});

test("the reading binds every identity, allowed field, exact handle and observation window", async () => {
 const f = await fixture();
 for (const change of [{ hostId: "wrong" }, { executorId: "wrong" }, { repository: "github:github.com/example/other" }, { path: f.path }]) {
  await expect(f.send({ ...f.value, ...change })).rejects.toThrow();
 }
 for (const change of [{ observedAt: f.now + 1 }, { validUntil: f.now }, { validUntil: f.now + 30000 }, { extra: true }]) {
  await expect(f.send({ ...f.value, sample: { ...f.value.sample, ...change } })).rejects.toThrow();
 }
 for (const name of ["Atlas", "second", "auto"]) {
  await expect(importCapacity(f.configFile, name, pipe(f.bytes), () => f.now)).rejects.toThrow();
 }
 expect(await f.read()).toEqual(f.original);
});

test("bounded UTF-8 input must contain a single complete reading", async () => {
 const f = await fixture();
 const padded = Buffer.concat([f.bytes, Buffer.alloc(8192 - f.bytes.length, 32)]);
 const malformed = Buffer.from(f.bytes);
 const index = malformed.indexOf(f.value.repository);
 expect(index).toBeGreaterThan(0);
 malformed[index] = 255;
 await expect(importCapacity(f.configFile, f.handle, pipe(malformed), () => f.now)).rejects.toMatchObject({ code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
 for (const input of [Buffer.alloc(0), Buffer.concat([f.bytes, f.bytes]), Buffer.concat([padded, Buffer.from(" ")])]) {
  await expect(importCapacity(f.configFile, f.handle, pipe(input), () => f.now)).rejects.toThrow();
 }
 expect(await f.read()).toEqual(f.original);
 await importCapacity(f.configFile, f.handle, pipe(padded), () => f.now);
 expect(await f.read()).toEqual(f.value);
});

test("an incomplete pipe times out without publishing even when a full JSON value arrived", async () => {
 const f = await fixture();
 async function* stalled() { yield f.bytes; await new Promise<void>(() => {}); }
 await expect(importCapacity(f.configFile, f.handle, stalled(), () => f.now)).rejects.toThrow("timeout");
 expect(await f.read()).toEqual(f.original);
});

test("the importer protects the pool and every other configured destination", async () => {
 const f = await fixture();
 const [first, second] = f.targets;
 const connector = join(f.root, "connector");
 const local = { ...second, endpoint: {
  executorId: second.endpoint.executorId, repository: second.endpoint.repository, transport: "unix",
  socketPath: join(f.root, "worker.sock"), receiverUid: 1402, connector, connectorSha256: "a".repeat(64),
 } };
 for (const path of [f.configFile, connector, local.endpoint.socketPath, second.capacityFile, f.root + "/./first.json"]) {
  await f.configure({ targets: [{ ...first, capacityFile: path }, local] });
  await expect(f.send()).rejects.toThrow();
 }
 expect(await f.read()).toEqual(f.original);
});

test("neither pool member can publish into another member's lock path", async () => {
 const f = await fixture();
 const [first, second] = f.targets;
 const lock = f.path + ".capacity-import";
 for (const capacityFile of [lock, join(lock, "other.json")]) {
  await f.configure({ targets: [first, { ...second, capacityFile }] });
  await expect(f.send()).rejects.toThrow("Conflicting");
  expect(await f.read()).toEqual(f.original);
 }
 const siblingLock = second.capacityFile + ".capacity-import";
 await mkdir(siblingLock, { mode: 0o700 });
 const nested = join(siblingLock, "other.json");
 await f.configure({ targets: [{ ...first, capacityFile: nested }, second] });
 await expect(f.send()).rejects.toThrow("Conflicting");
 await expect(stat(nested)).rejects.toMatchObject({ code: "ENOENT" });
});

test("unsafe files and directories cannot be replaced by a capacity reading", async () => {
 const f = await fixture();
 const other = join(f.root, "other");
 await link(f.path, other);
 await expect(f.send()).rejects.toThrow();
 await unlink(f.path);
 await symlink(other, f.path);
 await expect(f.send()).rejects.toThrow();
 expect(JSON.parse(await readFile(other, "utf8"))).toEqual(f.original);
 await unlink(f.path);
 await writeFile(f.path, "not capacity", { mode: 0o600 });
 await expect(f.send()).rejects.toThrow();
 await unlink(f.path);
 await chmod(f.root, 0o755);
 await expect(f.send()).rejects.toThrow();
 await chmod(f.root, 0o700);
 await mkdir(join(f.root, ".git"));
 await expect(f.send()).rejects.toThrow();
});

test("racing copies of a reading publish once", async () => {
 const f = await fixture();
 const attempts = await Promise.allSettled([f.send(), f.send()]);
 expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
 expect(await f.read()).toEqual(f.value);
});

test("a changed pool while the pipe is open refuses publication", async () => {
 const f = await fixture();
 async function* changed() {
  yield f.bytes;
  await f.configure({ defaultTarget: "second" });
 }
 await expect(importCapacity(f.configFile, f.handle, changed(), () => f.now)).rejects.toThrow("pool changed");
 expect(await f.read()).toEqual(f.original);
});

test("a sibling path through a directory alias cannot claim the same file", async () => {
 const f = await fixture();
 const [first, second] = f.targets;
 const alias = join(f.root, "alias");
 await symlink(f.root, alias);
 await f.configure({ targets: [first, { ...second, capacityFile: join(alias, "first.json") }] });
 await expect(f.send()).rejects.toThrow();
 expect(await f.read()).toEqual(f.original);
});

test("capacity output must remain private through input completion", async () => {
 const f = await fixture();
 async function* changed() {
  yield f.bytes;
  await chmod(f.root, 0o755);
 }
 await expect(importCapacity(f.configFile, f.handle, changed(), () => f.now)).rejects.toThrow();
 expect(await f.read()).toEqual(f.original);
});

test("missing output directories are never created", async () => {
 const f = await fixture();
 const parent = join(f.root, "absent");
 await f.configure({ targets: [{ ...f.targets[0], capacityFile: join(parent, "reading") }] });
 await expect(f.send()).rejects.toThrow();
 await expect(stat(parent)).rejects.toMatchObject({ code: "ENOENT" });
});

test("validation rejects clock reversal and a reading that expires before publication", async () => {
 const f = await fixture();
 for (const late of [f.now - 1, f.value.sample.validUntil]) {
  let reads = 0;
  await expect(importCapacity(f.configFile, f.handle, pipe(f.bytes), () => reads++ === 0 ? f.now : late)).rejects.toThrow();
  expect(await f.read()).toEqual(f.original);
 }
});
