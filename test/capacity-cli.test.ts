import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCapacity } from "../src/remote-test/collect-capacity.ts";
import { poolCandidates, readWorkerConfig } from "../src/remote-test/worker-pool.ts";
import { workerPool } from "./worker-pool.ts";

test("offline measurements pass through the CLI to placement without exposing private input", async () => {
 const root = await mkdtemp(join(await realpath(tmpdir()), "cap-cli-"));
 const command = (args: string[]) => [process.execPath, join(import.meta.dir, "../src/capacity-cli.ts"), ...args];
 const input = join(root, "reading.json");
 const run = (args: string[]) => Bun.spawnSync({
  cmd: command(args), stdin: Bun.file(input), stdout: "pipe", stderr: "pipe", timeout: 5000,
 });
 try {
  const repository = "github:github.com/example/demo";
  const pool = await workerPool(root, repository, async () => { throw Error("Unexpected launch"); });
  const proof = join(root, "proof.json");
  const { hostId, endpoint: { executorId }, handle } = pool.targets[0];
  const observedAt = Date.now();
  await writeFile(proof, JSON.stringify({
   hostId, executorId, repository, capacityDirectory: root, observedAt, validUntil: observedAt + 25000,
   topology: "linux-shared", sharedTestSlotVerified: true,
   worker: { workerCgroup: "/worker", hostOverheadBytes: 4096, workerOverheadBytes: 1024,
    workerBusyCores: 0, hierarchyVerified: true, limitsVerified: true }, healthy: true, isolated: true, cleanupConfirmed: true,
  }), { mode: 0o600 });
  const reading = await collectCapacity(proof, {
   now: Date.now, apple: async () => { throw Error("Unexpected Apple probe"); },
   linux: () => ({ freeMemoryBytes: 4 * 1024 ** 3, freeCores: 3, workerFreeCores: 2, workerFreeMemoryBytes: 2 * 1024 ** 3 }),
  });
  const args = ["import", pool.configFile, handle];
  const pipe = () => Bun.spawn(command(args), {
   stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  const stalled = pipe();
  try {
   stalled.stdin.write(JSON.stringify(reading));
   await stalled.stdin.flush();
   expect(await stalled.exited).toBe(1);
   expect(await new Response(stalled.stderr).text()).toBe("Capacity operation refused\n");
  } finally { stalled.stdin.end(); }
  const child = pipe();
  child.stdin.write(JSON.stringify(reading));
  await child.stdin.end();
  expect(await child.exited).toBe(0);
  const newer = { ...reading, sample: { ...reading.sample, observedAt: Date.now() } };
  await writeFile(input, JSON.stringify(newer), { mode: 0o600 });
  const result = run(args);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.length + result.stderr.length).toBe(0);
  const latest = { ...newer, sample: { ...newer.sample, observedAt: Date.now() } };
  expect(Bun.spawnSync({
   cmd: command(args), stdin: Buffer.from(JSON.stringify(latest)), stdout: "pipe", stderr: "pipe", timeout: 5000,
  }).exitCode).toBe(0);
  const config = await readWorkerConfig(pool.configFile);
  if (!("targets" in config)) throw Error("Expected pool");
  expect((await poolCandidates(config, Date.now()))[0].sample).toEqual(latest.sample);
  for (const bad of [args, ["collect", pool.configFile], ["import", proof, handle, "extra"]]) {
   const denied = run(bad);
   expect(denied.exitCode).toBe(1);
   expect(denied.stdout.length).toBe(0);
   expect(denied.stderr.toString()).toBe("Capacity operation refused\n");
  }
 } finally { await rm(root, { recursive: true, force: true }); }
}, 10000);
