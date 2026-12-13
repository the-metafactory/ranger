import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const socketTestRoot = () => realpathSync(mkdtempSync("/tmp/rws-"));
export const socketTestUid = process.geteuid!();

export function compileWorkerSocket(output: string, sameUid = false, prefix?: string) {
 const source = join(import.meta.dir, "../ops/worker-socket.c");
 const result = Bun.spawnSync(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
  ...(sameUid ? ["-DRANGER_SOCKET_TEST_SAME_UID"] : []), ...(prefix ? ["-include",prefix] : []), source, "-o", output]);
 if (result.exitCode !== 0) throw Error(result.stderr.toString());
}

export async function withWorkerSocket(receiver: string, config: string,
 run: (args: { binary: string; socket: string; uid: number }) => Promise<void>,
 peerUid = socketTestUid) {
 const root = socketTestRoot();
 const binary = join(root, "connector"), socket = join(root, "worker.sock");
 try {
  compileWorkerSocket(binary, true);
  const child = Bun.spawn([binary, "listen", socket, String(peerUid), receiver, config], {
   cwd: root, env: { SSH_ORIGINAL_COMMAND: "never-forward", UNWANTED: "never-forward" },
   stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  let status;
  try {
   const until = Date.now() + 4000;
   while (!existsSync(socket) || (statSync(socket).mode & 0o777) !== 0o666) {
    if (child.exitCode !== null || Date.now() >= until) throw Error("Socket listener failed to start");
    await Bun.sleep(10);
   }
   await run({ binary, socket, uid: socketTestUid });
  } finally {
   child.kill("SIGTERM");
   const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
   try { status = await child.exited; } finally { clearTimeout(timer); }
  }
  if (status !== 0 || existsSync(socket)) throw Error("Socket did not drain cleanly");
 } finally { rmSync(root, { recursive: true, force: true }); }
}
