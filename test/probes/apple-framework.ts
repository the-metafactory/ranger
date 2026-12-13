import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppleFrameworkProbe } from "../../src/remote-test/worker-container.ts";
import { guardedAppleProgram, verifyMarker } from "./apple-guest.ts";
import { runAppleProcess } from "./apple-process.ts";

export function appleFrameworkProbe(binary: string, manifest: string, invoke = runAppleProcess, now = Date.now): AppleFrameworkProbe {
 return {
  async preflight(image, timeoutMs) {
   if (timeoutMs <= 0 || (await invoke(binary, ["--check-manifest", manifest, image], undefined, timeoutMs)).code !== 0) {
    throw Error("Apple artifact check failed");
   }
  },
  async run(input) {
   const { image, program, proxySocket, timeoutMs, validUntil, sourceFile, returnFile } = input;
   const deadline = now() + timeoutMs;
   const assertFresh = () => {
    if (now() >= Math.min(validUntil, deadline)) throw Error("Apple guest admission expired");
   };
   assertFresh();
   const socket = await lstat(proxySocket);
   if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw Error("Expected private Apple proxy socket");
   const nonce = randomUUID();
   const guarded = guardedAppleProgram(program, nonce);
   const workDir = await realpath(await mkdtemp(join(dirname(proxySocket), "payload-")));
   const request = JSON.stringify({ image, program: guarded, workDir, proxySocket, timeoutMs, validUntil });
   let finished = false;
   let stopped = false;
   const child = invoke(binary, [manifest], request, timeoutMs, input.onLog).then(
    result => { finished = true; stopped = result.stopped; return { result }; },
    (error: unknown) => { finished = true; return { error }; },
   );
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
   try {
    const [staged] = await Promise.allSettled([stage()]);
    const completed = await child;
    if ("error" in completed) throw completed.error;
    if (staged.status === "rejected") throw staged.reason;
    const after = await lstat(proxySocket);
    if (!stopped || !after.isSocket() || after.dev !== socket.dev || after.ino !== socket.ino) throw Error("Unconfirmed Apple shutdown");
    const { code, stdout } = completed.result;
    if (now() >= deadline) throw Error("Apple worker deadline expired");
    if (code !== 0) return { code, stdout: "" };
    if (!staged.value) throw Error("Apple guest ended before isolation verification");
    const bundle = join(workDir, returnFile);
    const info = await lstat(bundle);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024) throw Error("Unexpected synthetic return bundle");
    await copyFile(bundle, join(input.workDir, returnFile), constants.COPYFILE_EXCL);
    return { code, stdout };
   } finally {
    await child;
    if (stopped) await rm(workDir, { recursive: true });
   }
  },
 };
}
