import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sshInvocation } from "../src/remote-test/ssh-client.ts";
import { runRecordedPass, WorkerNotLaunched, workerBundleDigest, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-only-")));
const entry = join(import.meta.dir, "../src/remote-test/worker-only.ts");
const binary = join(root, "receiver");
const endpoint = {
 target: "worker@fixture", executorId: "fixture", remoteCli: "/opt/operator's tools/ranger", remoteConfig: join(root, "private receiver.json"),
};
const config = {
 executorId: endpoint.executorId, repository: "github:github.com/example/project", stateRoot: root, configFile: join(root, "unused"),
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

function invoke(originalCommand?: string, args = pins(), data = input) {
 return Bun.spawnSync([binary, ...args], {
  cwd: root, stdin: data, env: { HOME: root, PATH: "/nonexistent", ...(originalCommand === undefined ? {} : { SSH_ORIGINAL_COMMAND: originalCommand }) },
 });
}

function denied(result: ReturnType<typeof invoke>) {
 expect(result.exitCode).toBe(1);
 expect(result.stdout.length).toBe(0);
 expect(result.stderr.toString()).toBe("Worker request refused.\n");
}

beforeAll(async () => {
 const build = Bun.spawnSync([process.execPath, "build", "--compile", "--minify", "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig", entry, "--outfile", binary], { cwd: root });
 if (build.exitCode !== 0) throw Error(build.stderr.toString());
 writeFileSync(endpoint.remoteConfig, JSON.stringify(config), { mode: 0o600 });
 await expect(runRecordedPass(root, request, async () => { throw new WorkerNotLaunched("private", undefined, "busy"); }))
  .rejects.toThrow(WorkerNotLaunched);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("compiled worker-only receiver accepts the exact SSH invocation and replays only its recorded outcome", () => {
 const result = invoke(original);
 expect(result.stderr.length).toBe(0);
 expect(result.exitCode).toBe(0);
 expect(JSON.parse(result.stdout.toString())).toEqual({ refused: true, reason: "busy", requestDigest: workerRequestDigest(request) });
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

test("the worker-only receiver refuses aliased, public and non-worker-only configuration", () => {
 for (const create of [symlinkSync, linkSync]) {
  const peer = { ...endpoint, remoteConfig: join(root, randomUUID()) };
  create(endpoint.remoteConfig, peer.remoteConfig);
  try { denied(invoke(command("worker-stdio", peer), pins(peer))); }
  finally { rmSync(peer.remoteConfig); }
 }
 chmodSync(endpoint.remoteConfig, 0o644);
 try { denied(invoke(original)); }
 finally { chmodSync(endpoint.remoteConfig, 0o600); }
 const legacy = { ...config, apple: undefined };
 const other = { ...endpoint, remoteConfig: join(root, "legacy.json") };
 writeFileSync(other.remoteConfig, JSON.stringify(legacy), { mode: 0o600 });
 denied(invoke(command("worker-stdio", other), pins(other)));
});
