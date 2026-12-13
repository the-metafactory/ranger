import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { AppleFrameworkProbe } from "./worker-container.ts";
import { guardedAppleProgram, verifyMarker } from "./apple-guest.ts";
import { readBundleSnapshot } from "./ssh-client.ts";
import { hasReturnBundle } from "./worker-bundle.ts";
import { runAppleProcess } from "./apple-process.ts";

export function appleFrameworkProbe(binary: string, manifest: string, invoke = runAppleProcess, now = Date.now): AppleFrameworkProbe {
 return appleFramework(binary, manifest, invoke, now);
}

export function appleSupervisedFramework(binary: string, manifest: string, manifestSha256: string, deadlineMs: number, invoke = runAppleProcess, now = Date.now): AppleFrameworkProbe {
 if (!isAbsolute(binary) || !isAbsolute(manifest) || !/^[0-9a-f]{64}$/.test(manifestSha256) || !Number.isSafeInteger(deadlineMs)) {
  throw Error("Invalid supervised Apple configuration");
 }
 return appleFramework(binary, manifest, invoke, now, { manifestSha256, deadlineMs });
}

function appleFramework(binary: string, manifest: string, invoke: typeof runAppleProcess, now: () => number,
 supervised?: { manifestSha256: string; deadlineMs: number }): AppleFrameworkProbe {
 const check = supervised ? ["--check-supervised", manifest, supervised.manifestSha256] : ["--check-manifest", manifest];
 const launch = supervised ? ["--supervised", manifest, supervised.manifestSha256] : [manifest];
 return {
  async preflight(image, timeoutMs) {
   if (supervised) timeoutMs = Math.min(timeoutMs, supervised.deadlineMs - now());
   if (timeoutMs <= 0 || (await invoke(binary, [...check, image], undefined, timeoutMs)).code !== 0) {
    throw Error("Apple artifact check failed");
   }
  },
  async run(input) {
   const { image, program, proxySocket, validUntil, sourceFile, returnFile } = input;
   const deadline = Math.min(now() + input.timeoutMs, supervised?.deadlineMs ?? Infinity);
   const assertFresh = () => {
    if (now() >= Math.min(validUntil, deadline)) throw Error("Apple guest admission expired");
   };
   assertFresh();
   const socket = await lstat(proxySocket);
   if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw Error("Expected private Apple proxy socket");
   const nonce = randomUUID();
   const guarded = guardedAppleProgram(program, nonce);
   const workDir = await realpath(await mkdtemp(join(dirname(proxySocket), "payload-")));
   const timeoutMs = deadline - now();
   if (timeoutMs <= 0 || now() >= validUntil) {
    await rmdir(workDir);
    throw Error("Apple guest admission expired");
   }
   const request = JSON.stringify({ image, program: guarded, workDir, proxySocket, timeoutMs, validUntil,
    ...(supervised && { deadlineMs: deadline }) });
   let finished = false;
   const child = invoke(binary, launch, request, timeoutMs, input.onLog).finally(() => { finished = true; });
   const stage = async () => {
    while (!finished) {
     assertFresh();
     if (verifyMarker(join(workDir, ".guest-ready"), nonce)) break;
     await Bun.sleep(20);
    }
    if (finished) return false;
    for (const file of [sourceFile, "bridge.ts", "prompt.txt"]) {
     assertFresh();
     await copyFile(join(input.workDir, file), join(workDir, file), constants.COPYFILE_EXCL);
    }
    const temporary = join(workDir, randomUUID());
    await writeFile(temporary, nonce, { flag: "wx", mode: 0o600 });
    assertFresh();
    await rename(temporary, join(workDir, ".host-ready"));
    return true;
   };
   const [completed, staged] = await Promise.allSettled([child, stage()]);
   if (completed.status === "rejected") throw completed.reason;
   const { code, stdout, stopped } = completed.value;
   try {
    if (staged.status === "rejected") throw staged.reason;
    const after = await lstat(proxySocket);
    if (!stopped || !after.isSocket() || after.dev !== socket.dev || after.ino !== socket.ino) throw Error("Unconfirmed Apple shutdown");
    if (now() >= deadline) throw Error("Apple worker deadline expired");
    if (code !== 0) return { code, stdout: "" };
    if (!staged.value) throw Error("Apple guest ended before isolation verification");
    const bundle = join(workDir, returnFile);
    if (!supervised || await hasReturnBundle(bundle)) {
     if (!supervised && (await lstat(bundle)).size > 16 * 1024 ** 2) throw Error("Oversize synthetic return bundle");
     const bytes = await readBundleSnapshot(bundle);
     await writeFile(join(input.workDir, returnFile), bytes, { flag: "wx", mode: 0o600 });
    }
    return { code, stdout };
   } finally {
    if (stopped) await rm(workDir, { recursive: true });
   }
  },
 };
}
