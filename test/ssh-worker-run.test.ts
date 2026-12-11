import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as dependency from "../src/node-dependency.ts";
import { runNode } from "../src/worker.ts";
import { restoreEnv, rig, type Rig } from "./implement-rig.ts";

const rigs: Rig[] = [];
afterEach(() => {
 for (const r of rigs.splice(0)) {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
 }
 restoreEnv();
});

const reachable = "https://dependency.example.test/";

async function remoteFixture(lane: "research" | "implement") {
 const r = await rig({});
 rigs.push(r);
 const { ctx } = r;
 if (lane === "research") {
  const path = join(r.dir, "data/acme__widgets-node-20.json");
  const node = JSON.parse(readFileSync(path, "utf8"));
  node.node.kind = "research";
  node.node.probes = [{ type: "git-ref-exists", ref: "research/remote-20" }];
  writeFileSync(path, JSON.stringify(node));
 }
 delete process.env.RANGER_WORKER_CMD;
 delete ctx.workerCommand;
 ctx.map.workerBackend = { kind: "ssh", configFile: join(r.dir, "target.json"), stateRoot: r.dir };
 ctx.map.reachable = reachable;
 const probes: string[] = [];
 const prompts: string[] = [];
 const localReads: string[] = [];
 ctx.endpointProbe = async url => { probes.push(url); return true; };
 ctx.endpointLookup = (_config, substrate) => { localReads.push(substrate); return null; };
 const unavailable = async () => { localReads.push("quota"); throw Error("no local quota"); };
 ctx.substrateReaders = { claude: unavailable, codex: unavailable, pi: unavailable };
 ctx.workerTransport = { async run(input) {
  prompts.push(input.prompt);
  return { code: 1, stdout: "", stderr: "offline worker stopped" };
 } };
 return { ...r, probes, prompts, localReads };
}

for (const lane of ["research", "implement"] as const) {
 test(`SSH ${lane} preflight checks map reachability without local model selection`, async () => {
  const { ctx, probes } = await remoteFixture(lane);
  const result = await dependency.nodePreflight({ config: ctx.config, map: ctx.map, lane, requiresModel: true, probe: ctx.endpointProbe,
   selector: async () => { throw Error("local selection"); } });
  expect(result.substrate).toBe("codex");
  expect(probes).toEqual([reachable]);
 });

 test(`SSH ${lane} passes use Codex remotely without local quota or model dependency`, async () => {
  const { ctx, journal, canonical, prompts, probes, localReads } = await remoteFixture(lane);
  const result = await runNode("20", ctx);
  expect({ count: prompts.length, detail: prompts.length ? "" : result.detail }).toEqual({ count: 1, detail: "" });
  expect(prompts[0]).toContain("/work/repo");
  expect(prompts[0]).not.toContain(canonical);
  expect(probes).toEqual([reachable]);
  expect(localReads).toEqual([]);
  expect(journal.getWorker("20", ctx.map.repo)?.substrate).toBe("codex");
  if (lane === "implement") expect(journal.lastSubstrateSession("codex")).toMatchObject({ kind: "worker", nodeId: "20" });
 });

 test(`SSH ${lane} refuses an unreachable map dependency before transport`, async () => {
  const { ctx, prompts } = await remoteFixture(lane);
  ctx.endpointProbe = async () => false;
  const result = await runNode("20", ctx);
  expect(result.detail).toContain("endpoint unreachable");
  expect(prompts).toEqual([]);
 });
}

test("SSH dispatch records the substrate returned by preflight for the worker and its session", async () => {
 const { ctx, journal, prompts } = await remoteFixture("implement");
 const preflight = spyOn(dependency, "nodePreflight").mockResolvedValue({ substrate: "pi", checks: [] });
 try {
  await runNode("20", ctx);
  expect(prompts).toHaveLength(1);
  expect(journal.getWorker("20", ctx.map.repo)?.substrate).toBe("pi");
  expect(journal.lastSubstrateSession("pi")).toMatchObject({ kind: "worker", nodeId: "20" });
 } finally { preflight.mockRestore(); }
});

test("SSH dispatch refuses a missing preflight substrate before any worker starts", async () => {
 const { ctx, prompts } = await remoteFixture("implement");
 const preflight = spyOn(dependency, "nodePreflight").mockResolvedValue({ checks: [] });
 try {
  const result = await runNode("20", ctx);
  expect(result.detail).toContain("SSH preflight selected no substrate");
  expect(prompts).toEqual([]);
 } finally { preflight.mockRestore(); }
});

test("SSH builds respect the operator's substrate restriction without fallback", async () => {
 const { ctx, prompts, localReads } = await remoteFixture("implement");
 ctx.config.substrates.builds = ["claude"];
 await expect(dependency.nodePreflight({ config: ctx.config, map: ctx.map, lane: "implement", requiresModel: true,
  probe: ctx.endpointProbe, selector: async () => "claude" })).rejects.toThrow("substrates.builds");
 const result = await runNode("20", ctx);
 expect(result.detail).toContain("substrates.builds");
 expect(prompts).toEqual([]);
 expect(localReads).toEqual([]);
});

test("a remote security ruling parks the implementation with its resume condition", async () => {
 const { ctx } = await remoteFixture("implement");
 let calls = 0;
 ctx.workerTransport = { async run({ recordedBase }) {
  calls++;
  return { code: 0, stdout: "", stderr: "", workerHead: recordedBase,
   blockedReport: "Access policy unclear\nGap: ruling security\nResume condition: principal decides who may read" };
 } };
 const result = await runNode("20", ctx);
 expect(result.detail).toContain("Access policy unclear");
 expect(result.detail).toContain("principal decides who may read");
 expect(calls).toBe(1);
});

test("an injected remote blocked report cannot trigger a release in another map", async () => {
 const { ctx } = await remoteFixture("implement");
 ctx.workerTransport = { async run({ recordedBase }) {
  return { code: 0, stdout: "", stderr: "", workerHead: recordedBase,
   blockedReport: "Missing SDK.\nGap: code\nNeeds-release: example/upstream\nResume condition: new tag" };
 } };
 const result = await runNode("20", ctx);
 expect(result.detail).toContain("Remote blocked reports cannot request a release");
});
