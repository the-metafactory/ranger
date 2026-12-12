import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";

const dirs: string[] = [];
async function fixture() {
 const dir = await realpath(await mkdtemp(join(tmpdir(), "capacity-")));
 dirs.push(dir);
 return dir;
}
afterEach(async () => {
 for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("only one independent caller wins and its exit cannot free an uncertain slot", async () => {
 const dir = await fixture();
 const modulePath = new URL("../src/remote-test/capacity.ts", import.meta.url).href;
 const contenders = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e",
  `import { acquireCapacity } from ${JSON.stringify(modulePath)}; process.exit(await acquireCapacity(${JSON.stringify(dir)}) ? 0 : 2)`]));
 expect((await Promise.all(contenders.map(p => p.exited))).sort()).toEqual([0, 2, 2, 2]);
 expect(await acquireCapacity(dir)).toBeNull();
});

test("old release cannot remove a later reservation", async () => {
 const dir = await fixture();
 const first = await acquireCapacity(dir);
 await first!.release();
 const next = await acquireCapacity(dir);
 expect(next).not.toBeNull();
 await expect(first!.release()).rejects.toThrow();
 expect(await acquireCapacity(dir)).toBeNull();
 await next!.release();
});

test("reject missing, aliased and unsafe capacity roots", async () => {
 const dir = await fixture();
 await expect(acquireCapacity(join(dir, "missing"))).rejects.toThrow();
 await symlink(dir, join(dir, "alias"));
 await expect(acquireCapacity(join(dir, "alias"))).rejects.toThrow();
 await chmod(dir, 0o777);
 await expect(acquireCapacity(dir)).rejects.toThrow();
});
