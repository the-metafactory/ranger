import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { killProcessGroup } from "../exec.ts";

const marker = Buffer.from("RANGER_APPLE_STOPPED\n");
const byteLimit = 65536;

export async function runAppleProcess(binary: string, argv: string[], input: string | undefined, timeoutMs: number, onLog?: (chunk: Uint8Array) => void): Promise<{ code: number; stdout: string; stopped: boolean }> {
 if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw Error("Invalid Apple timeout");
 if (!isAbsolute(binary) || Buffer.byteLength(input ?? "") > byteLimit) throw Error("Invalid Apple process request");
 const stdoutLimit = argv[0] === "--supervised" ? 1024 ** 2 : byteLimit;
 const child = spawn(binary, argv, { detached: true, cwd: "/", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" } });
 let tail = Buffer.alloc(0), logged = 0, bytes = 0;
 const chunks: Buffer[] = [];
 let interrupt: (() => void) | undefined;
 const onInterrupt = () => { process.exitCode = 130; interrupt?.(); };
 const onTerminate = () => { process.exitCode = 143; interrupt?.(); };
 let timer: ReturnType<typeof setTimeout> | undefined;
 const code = await new Promise<number>((resolve, reject) => {
  let failed = false;
  const abort = (error: unknown) => {
   if (failed) return;
   failed = true;
   if (child.pid) killProcessGroup(child.pid);
   child.stdin.destroy();
   child.stdout.destroy();
   child.stderr.destroy();
   reject(error instanceof Error ? error : Error("Apple process failure", { cause: error }));
  };
  interrupt = () => { abort(Error("Apple subprocess interrupted")); };
  process.once("SIGTERM", onTerminate);
  process.once("SIGINT", onInterrupt);
  timer = setTimeout(() => { abort(Error("Apple subprocess timeout")); }, timeoutMs);
  child.once("error", abort);
  child.once("close", (status, signal) => {
   if (status === null || signal) interrupt?.();
   else resolve(status);
  });
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", abort);
  child.stderr.on("data", (chunk: Buffer) => {
   tail = Buffer.concat([tail, chunk]).subarray(-marker.length - 1);
   if (onLog && logged < byteLimit) {
    const part = chunk.subarray(0, byteLimit - logged);
    logged += part.length;
    try { onLog(part); } catch (error) { abort(error); }
   }
  });
  child.stdout.on("data", (chunk: Buffer) => {
   bytes += chunk.length;
   if (bytes > stdoutLimit) abort(Error("Apple subprocess output limit exceeded"));
   else chunks.push(chunk);
  });
  child.stdin.end(input);
 }).finally(() => {
  clearTimeout(timer);
  process.off("SIGTERM", onTerminate);
  process.off("SIGINT", onInterrupt);
 });
 return { code, stdout: Buffer.concat(chunks).toString(), stopped: tail.equals(marker) || (tail[0] === 10 && tail.subarray(1).equals(marker)) };
}
