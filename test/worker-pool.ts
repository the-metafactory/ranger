import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import type { PlacementCandidate } from "../src/remote-test/placement.ts";
import type { SshRunner } from "../src/remote-test/ssh-client.ts";
import type { ContainerWorkerTransport, ContainerWorkerTransportResult } from "../src/remote-test/worker-bundle.ts";
import { serveWorker } from "../src/remote-test/worker-receiver.ts";

type Execute = (input: Parameters<ContainerWorkerTransport["run"]>[0], handle: string) => Promise<ContainerWorkerTransportResult>;

export async function workerPool(stateRoot: string, repository: string, execute: Execute) {
 const configFile = join(stateRoot, "pool.json");
 const targets = ["first", "second"].map((handle, i) => ({
  handle, alias: i ? "Birch" : "Atlas", hostId: `host-${i}`,
  endpoint: {
   repository, executorId: `executor-${i}`, timeoutSeconds: 600, target: `worker@host-${i}`,
   remoteCli: "/opt/ranger", remoteConfig: "/private/receiver.json",
  },
  capacityFile: join(stateRoot, handle + ".json"),
 }));
 const slots = targets.map(t => join(stateRoot, t.handle + "-slot"));
 const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
 const configure = (changes = {}) => save(configFile, { defaultTarget: "first", targets, ...changes });
 const sample = (i: number, changes: Partial<NonNullable<PlacementCandidate["sample"]>> = {}) => {
  const { hostId, endpoint: { executorId }, capacityFile } = targets[i];
  return save(capacityFile, { hostId, executorId, repository, sample: {
   linux: { proofDigest: "sha256:" + "d".repeat(64), workerFreeCores: 2, workerFreeMemoryBytes: 1.5 * 1024 ** 3 },
   observedAt: Date.now() - 1000, validUntil: Date.now() + 20_000, healthy: true, isolated: true,
   freeCores: 2, freeMemoryBytes: 3 * 1024 ** 3, available: true, testsIdle: true, cleanupConfirmed: true, ...changes,
  } });
 };
 await mkdir(stateRoot, { recursive: true, mode: 0o700 });
 await Promise.all([configure(), sample(0), sample(1), ...slots.map(s => mkdir(s, { mode: 0o700 })),
  ...targets.map(t => mkdir(join(stateRoot, t.handle), { mode: 0o700 }))]);
 const launches: string[] = [];
 const runner: SshRunner = async ({ args, input }) => {
  const index = targets.findIndex(t => t.endpoint.target === args.at(-2));
  const node = targets[index];
  if (!node) throw Error("Unknown synthetic worker");
  const receiver = {
   repository, executorId: node.endpoint.executorId, stateRoot: join(stateRoot, node.handle), configFile: "/private/worker.json",
  };
  const response = await serveWorker(input, receiver, { async run(work) {
   const slot = await acquireCapacity(slots[index]);
   if (!slot) return { notLaunched: true, refusal: "busy", code: 1, stdout: "", stderr: "busy" };
   launches.push(node.handle);
   const result = await execute(work, node.handle);
   if (result.cleanupFailed) return result;
   await slot.release();
   return { egress: { upstreamHost: "api.openai.com", requests: 0, bytes: 0, refused: 0 }, ...result, cleanupConfirmed: true };
  } });
  return { code: 0, stdout: JSON.stringify(response) };
 };
 return { configFile, stateRoot, targets, configure, sample, slots, launches, runner };
}
