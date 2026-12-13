import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CONTAINER_BOOTSTRAP_FLAGS } from "./isolation.ts";
import { REMOTE_TEST_LIMITS } from "./profiles.ts";
import { WORKER_USER } from "./worker-contract.ts";
import { APPLE_GUEST_SOCKET } from "./worker-apple-relay.ts";

const platform = z.object({ os: z.literal("linux"), architecture: z.literal("arm64") });
const tmpfs = ["rw", "nosuid", "nodev", "size=67108864", "mode=1777"];
const { cpuCores, memoryBytes, pids } = REMOTE_TEST_LIMITS;

function inspect(stdout: string): unknown {
 try { return JSON.parse(stdout); }
 catch (error) { throw Error("Unreadable Apple inspection", { cause: error }); }
}

export function appleWorker(engine: (args: string[]) => Promise<string>, image: string, workDir: string, publication: string) {
 const id = "ranger-worker-" + randomUUID();
 const nonce = randomUUID();
 const descriptor = z.object({ digest: z.literal(image.split("@")[1]) });
 const sockets = [{ hostPath: publication, containerPath: APPLE_GUEST_SOCKET }];
 const mounts = [
  { type: { tmpfs: {} }, source: "tmpfs", destination: "/tmp", options: tmpfs },
  { type: { virtiofs: {} }, source: workDir, destination: "/work", options: [] },
 ];
 const owned = async () => {
  const value = inspect(await engine(["inspect", id]));
  const identity = z.tuple([z.object({
   id: z.literal(id),
   configuration: z.object({ id: z.literal(id), labels: z.object({ "ranger.job": z.literal(nonce) }) }),
  })]);
  if (!identity.safeParse(value).success) throw Error("Apple worker identity changed");
  return value;
 };
 const verify = async (program: string) => {
  const policy = z.tuple([z.object({
   status: z.object({ state: z.literal("stopped"), networks: z.tuple([]) }),
   configuration: z.object({
    platform, image: z.object({ reference: z.literal(image), descriptor }),
    resources: z.object({ cpus: z.literal(cpuCores), memoryInBytes: z.literal(memoryBytes), cpuOverhead: z.literal(1) }),
    readOnly: z.literal(true), ssh: z.literal(false), virtualization: z.literal(false), rosetta: z.literal(false),
    runtimeHandler: z.literal("container-runtime-linux"),
    capAdd: z.tuple([]), capDrop: z.tuple([z.literal("ALL")]),
    dns: z.undefined(), networks: z.tuple([]), publishedPorts: z.tuple([]),
    publishedSockets: z.custom(value => isDeepStrictEqual(value, sockets)),
    mounts: z.custom(value => isDeepStrictEqual(value, mounts)),
    initProcess: z.object({
     executable: z.literal("bun"), terminal: z.literal(false), supplementalGroups: z.tuple([]),
     arguments: z.custom(value => isDeepStrictEqual(value, [...CONTAINER_BOOTSTRAP_FLAGS, "-e", program])),
     user: z.custom(value => isDeepStrictEqual(value, { id: WORKER_USER })),
     rlimits: z.tuple([z.object({ limit: z.literal("RLIMIT_NPROC"), soft: z.literal(pids), hard: z.literal(pids) })]),
    }),
   }),
  })]);
  if (!policy.safeParse(await owned()).success) throw Error("Apple worker isolation policy mismatch");
 };
 return {
  async preflight() {
   if (!isAbsolute(workDir) || /[,:\n\0]/.test(workDir)) throw Error("Unsafe Apple worker path");
   const work = lstatSync(workDir);
   if (!work.isDirectory() || work.uid !== process.getuid?.() || (work.mode & 0o077)) throw Error("Private Apple work directory required");
   const inspected = inspect(await engine(["image", "inspect", image]));
   const pinned = z.tuple([z.object({
    configuration: z.object({ name: z.literal(image), descriptor }),
    variants: z.array(z.unknown()).refine(items => items.some(item => z.object({ platform }).safeParse(item).success)),
   })]);
   if (!pinned.safeParse(inspected).success) throw Error("Pinned Apple worker image unavailable");
  },
  async create(program: string) {
   if (lstatSync(publication, { throwIfNoEntry: false })) throw Error("Apple socket publication occupied");
   const result = await engine([
    "create", "--name", id, "--label", "ranger.job=" + nonce, "--platform", "linux/arm64",
    "--network", "none", "--no-dns", "--read-only", "--cap-drop", "ALL",
    "--cpus", String(cpuCores), "--memory", String(memoryBytes / 1048576) + "M",
    "--uid", String(WORKER_USER.uid), "--gid", String(WORKER_USER.gid), "--ulimit", "nproc=" + String(pids),
    "--tmpfs", "/tmp:" + tmpfs.join(","), "--mount", "type=bind,source=" + workDir + ",target=/work",
    "--publish-socket", publication + ":" + APPLE_GUEST_SOCKET,
    "--entrypoint", "bun", image, ...CONTAINER_BOOTSTRAP_FLAGS, "-e", program,
   ]);
   if (result.trim() !== id) throw Error("Unexpected Apple worker identity");
   return id;
  },
  verify,
  async remove() {
   await owned();
   if ((await engine(["delete", "--force", id])).trim() !== id) throw Error("Unconfirmed Apple worker deletion");
   if (lstatSync(publication, { throwIfNoEntry: false })) throw Error("Apple socket publication remains");
   const remaining = (await engine(["list", "--all", "--quiet"])).trim();
   if (remaining.split("\n").some(line => !/^[a-zA-Z0-9_.-]*$/.test(line) || line === id)) {
    throw Error("Apple worker removal unverified");
   }
  },
 };
}
