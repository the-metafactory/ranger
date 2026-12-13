import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { appleAdmission } from "./apple-admission.ts";
import { appleSupervisedFramework } from "./apple-framework.ts";
import { privateDirectory } from "./artifacts.ts";
import { privateOperatorPath } from "./baseline.ts";
import { validateExecutorConfig } from "./executor.ts";
import { readPrivateJson } from "./private-io.ts";
import type { AppleFrameworkProbe, ContainerWorkerConfig } from "./worker-container.ts";
import { WorkerNotLaunched } from "./worker-ledger.ts";

const absolute = z.string().refine(isAbsolute);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const policyFields = {
 enabled: z.literal(true),
 helper: absolute,
 helperSha256: digest,
 manifest: absolute,
 manifestSha256: digest,
 healthUrls: z.array(z.string()).length(2),
};
export const AppleReceiverSchema = z.union([
 z.object({ ...policyFields, testConfigFile: absolute }).strict(),
 z.object({ ...policyFields, workerOnly: z.literal(true), transport: z.literal("unix").optional(), capacityDirectory: absolute }).strict(),
]);

export interface AppleReceiverDeps {
 admission(directory: string, urls: readonly string[]): Promise<{ capacityValidUntil: number }>;
 framework(helper: string, manifest: string, sha256: string, deadline: number): AppleFrameworkProbe;
}

export interface AppleReceiver {
 policy: z.infer<typeof AppleReceiverSchema>;
 executorId: string;
 deps?: AppleReceiverDeps;
}

async function snapshotHelper(policy: AppleReceiver["policy"], directory: string) {
 const path = policy.helper;
 if (await privateOperatorPath(path, true) !== path) throw Error("Noncanonical Apple helper");
 await privateDirectory(dirname(path));
 await privateDirectory(directory);
 const info = await lstat(path);
 if (!info.isFile() || info.nlink !== 1 || !(info.mode & 0o100) || info.size > 256 * 1024 * 1024) throw Error("Unsafe Apple helper");
 const copy = join(directory, "apple-helper");
 await copyFile(path, copy, constants.COPYFILE_EXCL);
 const hash = createHash("sha256");
 for await (const chunk of Bun.file(copy).stream()) hash.update(chunk);
 if (hash.digest("hex") !== policy.helperSha256) throw Error("Apple helper digest mismatch");
 await chmod(copy, 0o500);
 return copy;
}

export async function prepareAppleReceiver(
 { policy, executorId, deps = { admission: appleAdmission, framework: appleSupervisedFramework } }: AppleReceiver,
 config: ContainerWorkerConfig, directory: string, deadline: number,
) {
 try {
  if (!config.capacityDirectory) throw Error("Missing Apple capacity directory");
  if ("workerOnly" in policy) {
   if (policy.capacityDirectory !== config.capacityDirectory) throw Error("Apple worker slot mismatch");
   await privateDirectory(config.capacityDirectory);
  } else {
   const lane = validateExecutorConfig(await readPrivateJson(policy.testConfigFile));
   if (lane.capacityDirectory !== config.capacityDirectory || lane.executorId !== executorId) throw Error("Apple test lane mismatch");
  }
  const sample = await deps.admission(config.capacityDirectory, policy.healthUrls);
  const helper = await snapshotHelper(policy, directory);
  return { ...sample, framework: deps.framework(helper, policy.manifest, policy.manifestSha256, deadline) };
 } catch (error) {
  if (error instanceof WorkerNotLaunched) throw error;
  throw new WorkerNotLaunched("Apple receiver policy refused", { cause: error }, "policy");
 }
}
