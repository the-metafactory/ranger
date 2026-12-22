import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { runCmd } from "../src/exec.ts";
import { FencedError } from "../src/journal.ts";
import { nodeRecoveryScope, resetRecovery } from "../src/recovery.ts";
import { runNode } from "../src/worker.ts";
import { implementWorker, restoreEnv, rig, seedProbeOnBase, type Rig } from "./implement-rig.ts";

const REPO = "acme/widgets";
const NODE = "20";
const BRANCH = "node/20-add-the-feature-module";
const cleanup: Rig[] = [];

afterEach(() => {
 for (const r of cleanup.splice(0)) {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
 }
 restoreEnv();
});

type RigOptions = NonNullable<Parameters<typeof rig>[0]>;

async function passRig(opts: RigOptions) {
 const r = await rig(opts);
 cleanup.push(r);
 const prompts: string[] = [];
 const worker = { mode: "build" };
 r.ctx.worker = (prompt, o) => {
  prompts.push(prompt);
  return runCmd(implementWorker, [worker.mode, prompt], o);
 };
 const post = r.github.postComment.bind(r.github);
 return {
  r,
  worker,
  sessions: (heading: string) => prompts.filter((p) => p.includes(heading)).length,
  markers: (kind: string) => (r.github.comments.get(1) ?? []).filter((c) => c.body.startsWith(`<!-- ranger:${kind} `)).map((c) => c.body.split("\n")[0]),
  killOnce: (kind: string, when: "before the marker" | "after the marker") => {
   r.github.postComment = async (repo, n, body) => {
    if (!body.startsWith(`<!-- ranger:${kind} `)) return post(repo, n, body);
    r.github.postComment = post;
    if (when === "after the marker") await post(repo, n, body);
    throw new FencedError(`run-node killed ${when}`);
   };
  },
  killed: async () => {
   const outcome = await runNode(NODE, r.ctx);
   expect(outcome.status).not.toBe("awaiting-merge");
   expect(outcome.detail).toContain("run-node killed");
   resetRecovery(r.journal, nodeRecoveryScope(REPO, NODE));
   r.journal.updateWorker(NODE, REPO, { status: "claimed", startedAt: null, pid: null });
  },
 };
}

const redOnFirstReview = (at: { r?: Rig }) => async (round: number) => {
 if (round === 1 && at.r !== undefined) at.r.github.redHeads.add(await at.r.github.sha(BRANCH));
};

describe("a run killed between a pass's marker and its push resumes on the same counts", () => {
 test("a CI fix marked but never pushed grants its round once the resume pushes it", async () => {
  const at: { r?: Rig } = {};
  const p = await passRig({ blockers: [0, 1, 0], onReview: redOnFirstReview(at) });
  at.r = p.r;
  p.killOnce("ci-fix", "after the marker");
  await p.killed();
  const red = await p.r.github.sha(BRANCH);

  expect((await runNode(NODE, p.r.ctx)).status).toBe("awaiting-merge");
  expect(p.sessions("## CI fix pass")).toBe(1);
  expect(p.markers("ci-fix")).toHaveLength(1);
  expect(p.markers("ci-fix")[0]).toEndWith(` red=${red} -->`);
  expect(p.r.calls).toHaveLength(3);
 }, 60_000);

 test("a probe fix marked but never pushed grants its round once the resume pushes it", async () => {
  const p = await passRig({ blockers: [0, 1, 0], probe: "fake-probe branch-fixable {node}", probeRetry: "fake-probe branch-fixable {node} {failed}" });
  await seedProbeOnBase(p.r);
  p.killOnce("probe-fix", "after the marker");
  await p.killed();

  expect((await runNode(NODE, p.r.ctx)).status).toBe("awaiting-merge");
  expect(p.sessions("## Probe fix pass")).toBe(1);
  expect(p.markers("probe-fix")).toHaveLength(1);
  expect(p.r.calls).toHaveLength(3);
 }, 60_000);

 test("a finish pass pushed but never marked is not spent: the resume may run one more", async () => {
  const p = await passRig({ behavior: [1] });
  p.killOnce("finish-fix", "before the marker");
  await p.killed();
  expect(p.markers("finish-fix")).toEqual([]);
  p.worker.mode = "finish-noop";

  expect((await runNode(NODE, p.r.ctx)).status).toBe("awaiting-merge");
  expect(p.sessions("## Finish pass")).toBe(2);
  const head = await p.r.github.sha(BRANCH);
  expect(p.markers("finish-fix")).toEqual([`<!-- ranger:finish-fix sha=${head} red=${head} -->`]);
  expect(p.r.calls).toHaveLength(2);
 }, 60_000);
});

describe("a run killed after a pass landed keeps the round that pass granted", () => {
 const dieInRoundTwo = (first: (round: number) => Promise<void> = () => Promise.resolve()) => async (round: number) => {
  await first(round);
  if (round === 2) throw new FencedError("run-node killed in round 2");
 };

 test("a CI fix", async () => {
  const at: { r?: Rig } = {};
  const p = await passRig({ blockers: [0, 0, 1, 0], onReview: dieInRoundTwo(redOnFirstReview(at)) });
  at.r = p.r;
  await p.killed();
  expect((await runNode(NODE, p.r.ctx)).status).toBe("awaiting-merge");
  expect(p.sessions("## CI fix pass")).toBe(1);
  expect(p.r.calls).toHaveLength(4);
 }, 60_000);

 test("a finish pass", async () => {
  const p = await passRig({ blockers: [0, 0, 1, 0], behavior: [1, 0], onReview: dieInRoundTwo() });
  await p.killed();
  expect((await runNode(NODE, p.r.ctx)).status).toBe("awaiting-merge");
  expect(p.sessions("## Finish pass")).toBe(1);
  expect(p.r.calls).toHaveLength(4);
 }, 60_000);
});
