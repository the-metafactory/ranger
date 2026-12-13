import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withProbeSockets } from "./probes/apple-sockets.ts";
import { appleFrameworkProbe } from "./probes/apple-framework.ts";

test.each(["pass", "wrong", "link", "expired", "unstopped", "missing", "publication", "returned-link", "timeout", "expired-timeout", "failed", "failed-replacement"] as const)("Apple host exchange %s", async fault => {
 const root = await mkdtemp(join(tmpdir(), "apple-host-"));
 const publication = join(root, "publish");
 const proxy = Bun.serve({ unix: publication, fetch: () => new Response() });
 const image = "local/worker@sha256:" + "a".repeat(64);
 let ready = false;
 let now = 100;
 try {
  for (const file of ["bridge.ts", "prompt.txt", "source.bundle", "never-share"]) await writeFile(join(root, file), file);
  const framework = appleFrameworkProbe("/trusted/helper", "/private/config", async (binary, args, raw) => {
   expect(binary).toBe("/trusted/helper");
   if (!raw) {
    expect(args).toEqual(["--check-manifest", "/private/config", image]);
    return { code: 0, stdout: "", stopped: false };
   }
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
    else await writeFile(join(workDir, "out.bundle"), "verified later");
   } else expect(await readdir(workDir)).not.toContain("prompt.txt");
   if (fault === "publication") { await rm(publication); await writeFile(publication, "foreign"); }
   return { stopped: fault !== "unstopped", code: 0, stdout: "fixture" };
  }, () => now);
  await framework.preflight(image, 500);
  const run = () => framework.run({ workDir: root, image, proxySocket: publication, program: "console.log('fixture')", timeoutMs: 1000, validUntil: 200,
   sourceFile: "source.bundle", returnFile: "out.bundle", onLog: () => {} });
  if (fault === "pass") {
   expect(await run()).toMatchObject({ code: 0, stdout: "fixture" });
   expect(await readFile(join(root, "out.bundle"), "utf8")).toBe("verified later");
  } else if (fault === "unstopped" || fault === "missing") {
   const reason = fault === "unstopped" ? "Unconfirmed Apple shutdown" : "Apple guest ended before isolation verification";
   await expect(withProbeSockets(join(root, "report"), async () => ({ ...await run(), stderr: "" }))).rejects.toThrow(reason + ", cleanup uncertain");
  } else if (fault === "timeout" || fault === "expired-timeout") {
   await expect(run()).rejects.toThrow("Apple subprocess timeout");
   expect((await readdir(root)).some(file => file.startsWith("payload-"))).toBe(true);
  } else if (fault === "failed") {
   expect(await run()).toEqual({ code: 2, stdout: "" });
   expect((await readdir(root)).some(file => file.startsWith("payload-"))).toBe(false);
  } else {
   await expect(run()).rejects.toThrow();
   expect(await readdir(root)).not.toContain("out.bundle");
  }
  expect(ready).toBe(["pass", "unstopped", "publication", "returned-link"].includes(fault));
 } finally {
  await proxy.stop(true);
  await rm(root, { recursive: true, force: true });
 }
});
