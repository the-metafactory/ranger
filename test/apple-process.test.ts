import { expect, test } from "bun:test";
import { runAppleProcess } from "./probes/apple-process.ts";

const marker = "RANGER_APPLE_STOPPED";
const fixture = (script: string, input?: string, timeout = 2000, log?: (chunk: Uint8Array) => void) =>
 runAppleProcess("/bin/sh", ["-c", script, "fixture", "$(exit 1)"], input, timeout, log);

test("Apple runner isolates the environment, passes literal arguments and requires final stop evidence", async () => {
 const result = await fixture('printf "%s%s" "$1" "$HOME"; cat; echo RANGER_APPLE_STOPPED >&2; exit 2', "lines\n");
 expect(result).toEqual({ code: 2, stdout: "$(exit 1)lines\n", stopped: true });
 for (const line of ["", "guest: " + marker, marker + " ", marker + "\nlater", marker + "\n"]) {
  expect((await fixture("echo '" + line + "' >&2")).stopped).toBe(false);
 }
});

test("Apple runner bounds both payloads and drains stderr past the forwarding limit", async () => {
 await expect(runAppleProcess("sh", ["-c", "exit 0"], undefined, 500)).rejects.toThrow();
 await expect(fixture("cat >/dev/null", "é".repeat(32769))).rejects.toThrow();
 await expect(fixture("head -c 65537 /dev/zero")).rejects.toThrow();
 let logged = 0;
 const result = await fixture("cat; head -c 262144 /dev/zero >&2; echo >&2; echo RANGER_APPLE_STOPPED >&2", "x".repeat(65536), 2000, chunk => { logged += chunk.length; });
 expect(result.stdout.length).toBe(65536);
 expect(result.stopped).toBe(true);
 expect(logged).toBe(65536);
});

test("Apple runner rejects interrupted exits and kills the whole process group on timeout", async () => {
 await expect(fixture("echo RANGER_APPLE_STOPPED >&2; kill -KILL $$")).rejects.toThrow();
 let pidText = "";
 const child = fixture("sleep 4 & echo $! >&2; echo RANGER_APPLE_STOPPED >&2; wait", undefined, 200, chunk => { pidText += Buffer.from(chunk).toString(); });
 await expect(child).rejects.toThrow("timeout");
 const pid = Number(pidText.split("\n")[0]);
 expect(pid).toBeGreaterThan(1);
 for (let i = 0; i < 50; i++) {
  try { process.kill(pid, 0); } catch (error) {
   expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
   return;
  }
  await Bun.sleep(10);
 }
 throw Error("Apple fixture child survived timeout");
});

test("Apple runner fails closed for missing executables, invalid deadlines and log failures", async () => {
 await expect(runAppleProcess("/dev/null/missing", [], undefined, 100)).rejects.toThrow();
 await expect(fixture("exit 0", undefined, 0)).rejects.toThrow("timeout");
 await expect(fixture("echo RANGER_APPLE_STOPPED >&2", undefined, 500, () => { throw Error("lost log"); })).rejects.toThrow("lost log");
});

test.each(["SIGTERM", "SIGINT"] as const)("Apple runner rejects controller %s in an isolated fixture", async signal => {
 const source = `
  import { runAppleProcess } from "./probes/apple-process.ts";
  try {
   await runAppleProcess("/bin/sh", ["-c", "echo start >&2; sleep 1"], undefined, 2000,
    () => process.kill(process.pid, "${signal}"));
  } catch (error) {
   if (error.message.includes("interrupted") && process.exitCode === ${signal === "SIGINT" ? 130 : 143}) process.exit(0);
  }
  process.exit(1);
 `;
 const child = Bun.spawn([process.execPath, "-e", source], { cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" } });
 expect(await child.exited).toBe(0);
});
