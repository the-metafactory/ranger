import { withProbeSockets } from "./apple-sockets.ts";
import { appleProbeCapacity } from "./apple-capacity.ts";
import { readPrivateJson } from "../../src/remote-test/private-io.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { REMOTE_TEST_LIMITS } from "../../src/remote-test/profiles.ts";
import { WORKER_USER } from "../../src/remote-test/worker-contract.ts";
import { appleLauncher } from "../../src/remote-test/executor.ts";
import { SubstratesSchema } from "../../src/config.ts";
import { containerWorkerRun } from "../../src/remote-test/worker-bundle.ts";
import { createContainerWorkerTransport } from "../../src/remote-test/worker-container.ts";
import { startWorkerEgress } from "../../src/remote-test/worker-egress.ts";
import { codexResponse, reportedCommit } from "./codex-response.ts";

const [imageReference, engine, reading] = process.argv.slice(2);
const apple = engine === "--apple";
if (!imageReference || (process.argv.length !== 3 && !(apple && process.argv.length === 5 && isAbsolute(reading)))) {
 throw Error("Usage: worker-container.ts <digest-pinned image> [--apple <absolute private capacity reading file>]");
}
if (apple && (process.platform !== "darwin" || process.arch !== "arm64")) throw Error("Apple probe requires Apple silicon");
const capacity = apple ? appleProbeCapacity(await readPrivateJson(reading), Date.now()) : undefined;
const model = "gpt-5.4-mini";
const projectId = "proj_probe";
const command = (apple ? "bun verify-isolation.ts && " : "") + "echo RANGER_PROBE > smoke.txt && git add smoke.txt && git commit -qm smoke && echo COMMIT_CONFIRMED";
const calls: string[] = [];
const upstream = Bun.serve({
 hostname: "127.0.0.1", port: 0,
 async fetch(request) {
  if (new URL(request.url).pathname !== "/v1/responses" || request.headers.get("openai-project") !== projectId) return new Response(null, { status: 403 });
  const body = await request.json() as { model: string; input: unknown; max_output_tokens?: number };
  assert.equal(body.model, model);
  if (body.input === "ping") {
   assert.equal(body.max_output_tokens, 16);
   calls.push("ping");
   return Response.json({ status: "completed" });
  }
  const first = calls.length === 1;
  if (!first && !reportedCommit(body.input)) {
   calls.push("missing-result");
   return new Response(null, { status: 400 });
  }
  calls.push(first ? "commit" : "finish");
  return codexResponse(model, first ? command : undefined);
 },
});
const root = await realpath(await mkdtemp(join(apple ? "/private/tmp" : tmpdir(), "ranger-smoke-")));
try {
 const worktree = join(root, "checkout");
 await mkdir(worktree);
 const author = { name: "ranger-probe", email: "probe@example.invalid" };
 const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, ...args],
  { cwd: worktree, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
 git("init", "-q", "-b", "main");
 if (apple) {
  const source = await Bun.file(join(import.meta.dir, "apple-guest.ts")).text();
  const limits = { ...REMOTE_TEST_LIMITS, ...WORKER_USER };
  await writeFile(join(worktree, "verify-isolation.ts"), source +
   `
import { readFileSync } from "node:fs";
checkGuestLimits(path => readFileSync(path, "utf8"), ${JSON.stringify(limits)});
`);
  git("add", "verify-isolation.ts");
 }
 git("commit", "-qm", "base", "--allow-empty");
 const recordedBase = git("rev-parse", "HEAD");
 const credentialFile = join(root, "credential");
 const configFile = join(root, "worker.json");
 const now = Date.now();
 const budget = { projectId, hardLimitEnforced: true, limitUsd: 1, spentUsd: 0, readAt: now, periodStart: now, resetsAt: now + 120_000 };
 if (!apple) await writeFile(credentialFile, "synthetic-proxy-only-key", { mode: 0o600 });
 await writeFile(configFile, JSON.stringify({
  version: 1, imageReference, credentialFile, projectId, socketDirectory: apple ? root + ".sockets" : root, timeoutSeconds: 60,
  ...(capacity && { runtime: "apple", capacityDirectory: capacity.capacityDirectory }),
  budgetCommand: [process.execPath, "-e", `console.log(JSON.stringify(${JSON.stringify(budget)}))`],
 }), { mode: 0o600 });
 const transport = createContainerWorkerTransport({ kind: "container", configFile, stateRoot: root }, {
  config: { substrates: SubstratesSchema.parse({ codex: { model } }) },
  ...(capacity && { appleLauncher, deadlineMs: now + 60_000, capacityValidUntil: capacity.capacityValidUntil }),
  startEgress: options => startWorkerEgress({ ...options, dial: `http://127.0.0.1:${upstream.port}` }),
 });
 const run = containerWorkerRun({ worktree, base: "main", recordedBase, fetchedBaseTip: null, author, transport });
 const smoke = () => run("Create and commit smoke.txt with the requested marker.", {});
 const result = await (apple ? withProbeSockets(root + ".sockets", smoke) : smoke());
 assert.equal(result.code, 0, result.stderr);
 if (apple) assert.equal("cleanupConfirmed" in result && result.cleanupConfirmed, true);
 assert.deepEqual(calls, ["ping", "commit", "finish"]);
 assert.equal(git("rev-parse", "HEAD^"), recordedBase);
 assert.equal(git("diff", "--name-status", recordedBase, "HEAD"), "A\tsmoke.txt");
 assert.equal(git("show", "HEAD:smoke.txt"), "RANGER_PROBE");
 assert.equal(git("status", "--porcelain"), "");
 console.log(JSON.stringify({ status: "passed", ...(apple && { runtime: "apple" }), imageReference, calls, head: git("rev-parse", "HEAD") }));
} finally {
 await upstream.stop(true);
 await rm(root, { recursive: true, force: true });
}
