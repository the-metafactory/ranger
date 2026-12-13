import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withProbeSockets } from "./probes/apple-sockets.ts";
import type { runAppleProcess } from "../src/remote-test/apple-process.ts";
import { appleFrameworkProbe, appleSupervisedFramework } from "../src/remote-test/apple-framework.ts";
import { copyBundleSnapshot } from "../src/remote-test/ssh-client.ts";

test("Apple return staging copies multiple chunks exactly and refuses an occupied destination", async () => {
 const root = await mkdtemp(join(tmpdir(), "apple-copy-"));
 try {
  const source = join(root, "source");
  const destination = join(root, "destination");
  const bytes = Buffer.alloc(3 * 65536 + 11);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  await writeFile(source, bytes);
  await copyBundleSnapshot(source, destination);
  expect(await readFile(destination)).toEqual(bytes);
  await writeFile(source, "other");
  await expect(copyBundleSnapshot(source, destination)).rejects.toThrow("EEXIST");
  expect(await readFile(destination)).toEqual(bytes);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test.each(["pass", "wrong", "link", "expired", "unstopped", "missing", "publication", "returned-link", "timeout", "expired-timeout", "failed", "failed-replacement", "unchanged", "blocked", "oversize"] as const)("Apple host exchange %s", async fault => {
 const root = await mkdtemp(join(tmpdir(), "apple-host-"));
 const publication = join(root, "publish");
 const proxy = Bun.serve({ unix: publication, fetch: () => new Response() });
 const image = "local/worker@sha256:" + "a".repeat(64);
 let ready = false;
 let now = 100;
 try {
  for (const file of ["bridge.ts", "prompt.txt", "source.bundle", "never-share"]) await writeFile(join(root, file), file);
  const supervised = fault === "unchanged" || fault === "blocked" || fault === "oversize";
  const digest = "a".repeat(64);
  const output = supervised ? "RANGER_WORKER_RESULT " + JSON.stringify({ status: "ran", exitCode: 0, head: "a".repeat(40),
   blockedReport: fault === "blocked" ? "blocked" : undefined }) : "fixture";
  const invoke: typeof runAppleProcess = async (binary, args, raw) => {
   expect(binary).toBe("/trusted/helper");
   if (!raw) {
    expect(args).toEqual(supervised ? ["--check-supervised", "/private/config", digest, image] :
     ["--check-manifest", "/private/config", image]);
    return { code: 0, stdout: "", stopped: false };
   }
   expect(args).toEqual(supervised ? ["--supervised", "/private/config", digest] : ["/private/config"]);
   if (supervised) expect(JSON.parse(raw)).toHaveProperty("deadlineMs", 1100);
   else expect(JSON.parse(raw)).not.toHaveProperty("deadlineMs");
   expect(JSON.parse(raw)).toMatchObject({ validUntil: 200, timeoutMs: 1000 });
   const { program, workDir } = JSON.parse(raw) as { program: string; workDir: string };
   expect(await readdir(workDir)).toEqual([]);
   const nonce = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/.exec(program)?.[0];
   if (!nonce) throw Error("Missing challenge");
   if (fault === "timeout" || fault === "expired-timeout") {
    if (fault === "expired-timeout") { now = 200; await Bun.sleep(50); }
    throw Error("Apple subprocess timeout");
   }
   if (fault === "failed" || fault === "failed-replacement") {
    if (fault === "failed-replacement") { await rm(publication); await writeFile(publication, "foreign"); }
    return { stopped: true, code: 2, stdout: "foreign content" };
   }
   if (fault === "expired") now = 200;
   const marker = join(workDir, ".guest-ready");
   if (fault === "link") await symlink(join(root, "never-share"), marker);
   else if (fault !== "missing") await writeFile(marker, fault === "wrong" ? "x".repeat(36) : nonce);
   for (let i = 0; i < 50; i++) {
    if ((await readdir(workDir)).includes(".host-ready")) { ready = true; break; }
    await Bun.sleep(4);
   }
   if (ready) {
    expect(await readFile(join(workDir, ".host-ready"), "utf8")).toBe(nonce);
    expect(await readdir(workDir)).not.toContain("never-share");
    expect(await readFile(join(workDir, "prompt.txt"), "utf8")).toBe("prompt.txt");
    if (fault === "returned-link") await symlink(join(root, "never-share"), join(workDir, "out.bundle"));
    else if (fault === "oversize") {
     await writeFile(join(workDir, "out.bundle"), "");
     await truncate(join(workDir, "out.bundle"), 64 * 1024 ** 2 + 1);
    } else if (fault !== "unchanged" && fault !== "blocked") await writeFile(join(workDir, "out.bundle"), "verified later");
   } else expect(await readdir(workDir)).not.toContain("prompt.txt");
   if (fault === "publication") { await rm(publication); await writeFile(publication, "foreign"); }
   return { stopped: fault !== "unstopped", code: 0, stdout: output };
  };
  const framework = supervised ? appleSupervisedFramework("/trusted/helper", "/private/config", digest, 3000, invoke, () => now) :
   appleFrameworkProbe("/trusted/helper", "/private/config", invoke, () => now);
  await framework.preflight(image, 500);
  const run = () => framework.run({ workDir: root, image, proxySocket: publication, program: "console.log('fixture')", timeoutMs: 1000, validUntil: 200,
   sourceFile: "source.bundle", returnFile: "out.bundle", onLog: () => {} });
  if (fault === "pass") {
   expect(await run()).toMatchObject({ code: 0, stdout: output });
   expect(await readFile(join(root, "out.bundle"), "utf8")).toBe("verified later");
  } else if (fault === "unchanged" || fault === "blocked") {
   expect(await run()).toEqual({ code: 0, stdout: output });
   expect(await readdir(root)).not.toContain("out.bundle");
  } else if (fault === "unstopped" || fault === "missing") {
   const reason = fault === "unstopped" ? "Unconfirmed Apple shutdown" : "Apple guest ended before isolation verification";
   await expect(withProbeSockets(join(root, "report"), async () => ({ ...await run(), stderr: "" }))).rejects.toThrow(reason + ", cleanup uncertain");
  } else if (fault === "timeout" || fault === "expired-timeout") {
   await expect(run()).rejects.toThrow("Apple subprocess timeout");
   expect((await readdir(root)).some(file => file.startsWith("payload-"))).toBe(true);
  } else if (fault === "failed") {
   expect(await run()).toEqual({ code: 2, stdout: "" });
   expect((await readdir(root)).some(file => file.startsWith("payload-"))).toBe(false);
  } else if (fault === "oversize") {
   await expect(run()).rejects.toThrow("Bundle exceeds SSH upload limit");
   expect(await readdir(root)).not.toContain("out.bundle");
  } else {
   await expect(run()).rejects.toThrow();
   expect(await readdir(root)).not.toContain("out.bundle");
  }
  expect(ready).toBe(["pass", "unstopped", "publication", "returned-link", "unchanged", "blocked", "oversize"].includes(fault));
 } finally {
  await proxy.stop(true);
  await rm(root, { recursive: true, force: true });
 }
});

test("supervised Apple helper pins both invocations and caps the deadline without synthetic fallback", async () => {
 const root = await mkdtemp(join(tmpdir(), "supervised-"));
 const proxySocket = join(root, "socket");
 const proxy = Bun.serve({ unix: proxySocket, fetch: () => new Response() });
 try {
  const manifest = "/private/manifest";
  const digest = "a".repeat(64);
  const image = "local/worker@sha256:" + "b".repeat(64);
  let now = 100;
  let calls = 0;
  const framework = appleSupervisedFramework("/trusted/helper", manifest, digest, 1_000_100, async (binary, args, raw, timeout) => {
   calls++;
   expect(binary).toBe("/trusted/helper");
   if (!raw) {
    expect(args).toEqual(["--check-supervised", manifest, digest, image]);
    expect(timeout).toBe(500);
   } else {
    expect(args).toEqual(["--supervised", manifest, digest]);
    expect(timeout).toBe(1_000_000);
    expect(JSON.parse(raw)).toMatchObject({ image, timeoutMs: timeout, validUntil: 200, deadlineMs: 1_000_100 });
   }
   return { code: raw ? 1 : 0, stdout: "", stopped: !!raw };
  }, () => now);
  const input = { workDir: root, image, proxySocket, program: "worker", timeoutMs: 2_000_000, validUntil: 200,
   sourceFile: "source.bundle", returnFile: "out.bundle", onLog: () => {} };
  await framework.preflight(image, 500);
  expect(await framework.run(input)).toEqual({ code: 1, stdout: "" });
  now = 1_000_100;
  await expect(framework.preflight(image, 500)).rejects.toThrow();
  await expect(framework.run({ ...input, validUntil: now + 100 })).rejects.toThrow();
  expect(calls).toBe(2);
  expect(() => appleSupervisedFramework("/trusted/helper", manifest, "unbound", 1_000_100)).toThrow();
 } finally {
  await proxy.stop(true);
  await rm(root, { recursive: true, force: true });
 }
});
