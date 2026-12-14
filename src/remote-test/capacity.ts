import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

export const capacityDirectorySchema = z.string().refine(isAbsolute);

export async function capacitySlot(directory: string): Promise<string> {
 const root = capacityDirectorySchema.parse(directory);
 const info = await lstat(root);
 if (!info.isDirectory() || await realpath(root) !== root || (info.mode & 0o002) ||
     ((info.mode & 0o020) && (!(info.mode & 0o1000) || info.uid !== 0))) {
  throw Error("Unsafe capacity directory");
 }
 return join(root, "ranger-active");
}

export async function capacityOccupied(directory: string) {
 const slot = await capacitySlot(directory);
 return lstat(slot).then(() => true, (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return false;
 });
}

export async function acquireCapacity(directory: string | undefined): Promise<{ release(): Promise<void> } | null> {
 if (directory === undefined) return { release: () => Promise.resolve() };
 const slot = await capacitySlot(directory);
 try {
  await mkdir(slot, { mode: 0o700 });
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
  throw error;
 }
 const owner = join(slot, randomUUID());
 await mkdir(owner, { mode: 0o700 });
 return {
  async release() {
   await rmdir(owner);
   await rmdir(slot);
  },
 };
}
