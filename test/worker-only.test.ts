import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { withWorkerSocket } from "./worker-socket-fixture.ts";
import { sshInvocation } from "../src/remote-test/ssh-client.ts";
import { runRecordedPass, WorkerNotLaunched, workerBundleDigest, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-only-")));
const local = join(root, "local");
const binary = join(root, "receiver");
const endpoint = {
 target: "worker@fixture", executorId: "fixture", remoteCli: "/opt/operator's tools/ranger", remoteConfig: join(root, "private receiver.json"),
};
const localEndpoint = { ...endpoint, remoteConfig: join(root, "local.json") };
const config = {
 executorId: endpoint.executorId, repository: "github:github.com/example/project", stateRoot: root, configFile: join(root, "worker.json"),
 apple: {
  enabled: true, workerOnly: true, capacityDirectory: root, helper: join(root, "helper"), helperSha256: "a".repeat(64),
  manifest: join(root, "manifest"), manifestSha256: "b".repeat(64),
  healthUrls: ["http://127.0.0.1:1000/", "http://127.0.0.1:1000/contract"],
 },
};
const now = Date.now();
const request = {
 version: 1 as const, jobId: randomUUID(), generation: 1, executorId: config.executorId, repository: config.repository,
 scopeId: workerBundleDigest(Buffer.from("scope")), sourceDigest: workerBundleDigest(Buffer.from("x")), sourceBytes: 1,
 base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null, author: { name: "Example", email: "example@example.com" },
 prompt: "private-prompt", deadlineMs: now + 120000, requiresSharedSlot: true as const,
 capacityObservedAt: now, capacityValidUntil: now + 30000,
};
const input = Buffer.from(JSON.stringify(request) + "\n");
const command = (operation: "worker-stdio" | "serve-stdio", peer = endpoint) =>
 sshInvocation(peer, operation, input, undefined, 1000).args.at(-1)!;
const original = command("worker-stdio");
const pins = (peer = endpoint) => ["--config", peer.remoteConfig, "--cli", peer.remoteCli];
const localPins = (peer = localEndpoint) => ["--local-stdio", "--config", peer.remoteConfig];

function run(program: string, args: string[], data: Buffer, env: Record<string, string> = {}) {
 return Bun.spawnSync([program, ...args], {
  cwd: root, stdin: data, env: { HOME: root, PATH: "/nonexistent", ...env }, timeout: 10000,
 });
}

function invoke(originalCommand?: string, args = pins(), data = input) {
 return run(binary, args, data, originalCommand === undefined ? {} : { SSH_ORIGINAL_COMMAND: originalCommand });
}

function denied(result: ReturnType<typeof invoke>) {
 expect(result.exitCode).toBe(1);
 expect(result.stdout.length).toBe(0);
 expect(result.stderr.toString()).toBe("Worker request refused.\n");
}

beforeAll(async () => {
 for (const [name, path] of [["worker-only", binary], ["worker-local", local]]) {
  const entry = join(import.meta.dir, "../src/remote-test", name + ".ts");
  const build = Bun.spawnSync([process.execPath, "build", "--compile", "--minify", "--no-compile-autoload-dotenv",
   "--no-compile-autoload-bunfig", entry, "--outfile", path], { cwd: root });
  if (build.exitCode !== 0) throw Error(build.stderr.toString());
  chmodSync(path, 0o500);
 }
 writeFileSync(config.configFile, JSON.stringify({
  version: 1, runtime: "apple", capacityDirectory: root, imageReference: "localhost/worker@sha256:" + "a".repeat(64),
  projectId: "proj_fixture", credentialFile: join(root, "absent"), socketDirectory: join(root, "s"), timeoutSeconds: 60,
 }), { mode: 0o600 });
 writeFileSync(endpoint.remoteConfig, JSON.stringify(config), { mode: 0o600 });
 writeFileSync(localEndpoint.remoteConfig, JSON.stringify({ ...config, apple: { ...config.apple, transport: "unix" } }), { mode: 0o600 });
 await expect(runRecordedPass(root, request, async () => { throw new WorkerNotLaunched("private", undefined, "busy"); }))
  .rejects.toThrow(WorkerNotLaunched);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function busy(result: ReturnType<typeof invoke>, job = request) {
 expect(result.stderr.length).toBe(0);
 expect(result.exitCode).toBe(0);
 expect(JSON.parse(result.stdout.toString())).toEqual({ refused: true, reason: "busy", requestDigest: workerRequestDigest(job) });
}

test("compiled worker-only receiver accepts the exact SSH invocation and replays only its recorded outcome", () => {
 busy(invoke(original));
});

test("local and SSH worker-only entries cannot substitute for one another", () => {
 busy(run(local, localPins(), input));
 denied(invoke(original, localPins()));
 denied(invoke(command("worker-stdio", localEndpoint), pins(localEndpoint)));
 denied(run(local, localPins(endpoint), input));
 for (const args of [[], pins(), localPins().slice(1), [...localPins(), "extra"], ["serve-stdio", ...localPins().slice(1)]]) {
  denied(run(local, args, input));
 }
 for (const key of ["SSH_ORIGINAL_COMMAND", "SSH_CLIENT", "SSH_CONNECTION", "SSH_AUTH_SOCK"]) {
  denied(run(local, localPins(), input, { [key]: original }));
 }
 denied(run(local, localPins(), Buffer.from('{"version":4,"operation":"receipt-list"}\n')));
});

test("native listener passes submission and lookup to the local receiver and refuses test requests", async () => {
 await withWorkerSocket(local, localEndpoint.remoteConfig, async ({ binary, socket, uid }) => {
  const exchange = (data: Buffer) => run(binary, ["connect", socket, String(uid)], data);
  const now = Date.now();
  const job = { ...request, jobId: randomUUID(), deadlineMs: now + 120000, capacityObservedAt: now, capacityValidUntil: now + 30000 };
  const header = Buffer.from(JSON.stringify(job) + "\n");
  const held = await acquireCapacity(root);
  if (!held) throw Error("Cannot reserve fixture slot");
  try {
   busy(exchange(Buffer.concat([header, Buffer.from("x")])), job);
   expect(await acquireCapacity(root)).toBeNull();
  } finally { await held.release(); }
  busy(exchange(header), job);
  const testRequest = exchange(Buffer.from('{"version":4,"operation":"receipt-list"}\n'));
  expect(testRequest.exitCode).toBe(1);
  expect(testRequest.stdout.length).toBe(0);
 });
});

test("worker-only receiver rejects test commands, aliases and substitutions without shell evaluation", () => {
 const touched = join(root, "unexpected");
 for (const incoming of [
  undefined, "", command("serve-stdio"), original.replace("worker-stdio", "execute"), "worker-stdio",
  original + " ", original + "\n", original + " --help", original + "; /usr/bin/touch " + touched,
  command("worker-stdio", { ...endpoint, remoteCli: "/opt/other" }),
  command("worker-stdio", { ...endpoint, remoteConfig: join(root, "other.json") }),
 ]) denied(invoke(incoming));
 expect(existsSync(touched)).toBe(false);
 denied(invoke(original, pins(), Buffer.from('{"version":4,"operation":"receipt-list","after":"private-input"}\n')));
});

test("fixed pins reject extra, missing, repeated and noncanonical local arguments", () => {
 for (const args of [[], pins().slice(0, 2), [...pins(), "--help"], [...pins(), ...pins()], pins().reverse()]) denied(invoke(original, args));
 for (const remoteCli of ["relative", "/opt/../other", "/private/tool\n"]) {
  const peer = { ...endpoint, remoteCli };
  denied(invoke(command("worker-stdio", peer), pins(peer)));
 }
});

test.each([endpoint, localEndpoint])("worker-only receiver refuses aliased, public and non-worker-only configuration", peer => {
 const refused = (path: string) => {
  const copy = { ...peer, remoteConfig: path };
  denied(peer === endpoint ? invoke(command("worker-stdio", copy), pins(copy)) : run(local, localPins(copy), input));
 };
 for (const create of [symlinkSync, linkSync]) {
  const path = join(root, randomUUID());
  create(peer.remoteConfig, path);
  try { refused(path); }
  finally { rmSync(path); }
 }
 chmodSync(peer.remoteConfig, 0o644);
 try { refused(peer.remoteConfig); }
 finally { chmodSync(peer.remoteConfig, 0o600); }
 const other = join(root, "legacy.json");
 writeFileSync(other, JSON.stringify({ ...config, apple: undefined }), { mode: 0o600 });
 refused(other);
});
