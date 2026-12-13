import { randomUUID } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { copyFile, lstat, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppleFrameworkProbe } from "../../src/remote-test/worker-container.ts";
import { guardedAppleProgram } from "./apple-guest.ts";
import { runAppleProcess } from "./apple-process.ts";

async function ready(path: string, nonce: string) {
 const entry = lstatSync(path, { throwIfNoEntry: false });
 if (!entry) return false;
 if (!entry.isFile() || entry.nlink !== 1 || entry.size > nonce.length) throw Error("Unexpected Apple guest marker");
 if (entry.size < nonce.length) return false;
 const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const info = await file.stat();
  const data = Buffer.alloc(nonce.length + 1);
  if (entry.dev !== info.dev || entry.ino !== info.ino || (await file.read(data)).bytesRead !== nonce.length ||
      !data.subarray(0, nonce.length).equals(Buffer.from(nonce))) throw Error("Apple guest challenge mismatch");
  return true;
 } finally { await file.close(); }
}

export function appleFrameworkProbe(binary: string, manifest: string, invoke = runAppleProcess, now = Date.now): AppleFrameworkProbe {
 return {
  async preflight(image, timeoutMs) {
   if (timeoutMs <= 0 || (await invoke(binary, ["--check", manifest, image], undefined, timeoutMs)).code !== 0) {
    throw Error("Apple artifact check failed");
   }
  },
  async run(input) {
   const { image, program, proxySocket, timeoutMs, validUntil, sourceFile, returnFile } = input;
   const socket = await lstat(proxySocket);
   if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw Error("Expected private Apple proxy socket");
   const deadline = now() + timeoutMs;
   const nonce = randomUUID();
   const guarded = guardedAppleProgram(program, nonce);
   const workDir = await realpath(await mkdtemp(join(dirname(proxySocket), "payload-")));
   const request = JSON.stringify({ image, program: guarded, workDir, proxySocket, timeoutMs });
   let finished = false;
   let stopped = false;
   const child = invoke(binary, [manifest], request, timeoutMs, input.onLog).then(
    result => { finished = true; stopped = result.stopped; return { result }; },
    (error: unknown) => { finished = true; return { error }; },
   );
   const assertFresh = () => {
    if (now() >= Math.min(validUntil, deadline)) throw Error("Apple guest admission expired");
   };
   try {
    while (!finished) {
     assertFresh();
     if (await ready(join(workDir, ".guest-ready"), nonce)) break;
     await Bun.sleep(20);
    }
    if (finished) throw Error("Apple guest ended before isolation verification");
    for (const file of [sourceFile, "bridge.ts", "prompt.txt"]) {
     assertFresh();
     await copyFile(join(input.workDir, file), join(workDir, file), constants.COPYFILE_EXCL);
    }
    const temporary = join(workDir, randomUUID());
    await writeFile(temporary, nonce, { flag: "wx", mode: 0o600 });
    assertFresh();
    await rename(temporary, join(workDir, ".host-ready"));
    const completed = await child;
    if ("error" in completed) throw completed.error;
    const after = await lstat(proxySocket);
    if (!stopped || !after.isSocket() || after.dev !== socket.dev || after.ino !== socket.ino) throw Error("Unconfirmed Apple shutdown");
    const { code, stdout } = completed.result;
    if (now() >= deadline) throw Error("Apple worker deadline expired");
    if (code === 0) {
     const bundle = join(workDir, returnFile);
     const info = await lstat(bundle);
     if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024) throw Error("Unexpected synthetic return bundle");
     await copyFile(bundle, join(input.workDir, returnFile), constants.COPYFILE_EXCL);
    }
    return { code, stdout };
   } finally {
    await child;
    if (stopped) await rm(workDir, { recursive: true });
   }
  },
 };
}
