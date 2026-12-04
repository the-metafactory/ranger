import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sageReview } from "../src/review.ts";
import { fixturesBin, restoreEnv } from "./implement-rig.ts";

const dirs: string[] = [];

afterEach(() => {
 for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
 restoreEnv();
});

function argLog(): string {
 const dir = mkdtempSync(join(tmpdir(), "ranger-sage-timeout-"));
 dirs.push(dir);
 const file = join(dir, "args");
 process.env.SAGE_FAKE_ARGS = file;
 return file;
}

async function argvOf(opts: { lensTimeoutSec?: number }): Promise<string[]> {
 const file = argLog();
 await sageReview("acme/widgets", 7, "ghp_readonly", { command: join(fixturesBin, "fake-sage"), substrate: "codex", ...opts });
 return readFileSync(file, "utf8").trim().split("\n").flatMap((line) => line.split(" "));
}

test("sage review gets --timeout 1500 when the config sets no per-lens limit (node #613)", async () => {
 expect(await argvOf({})).toEqual(["review", "acme/widgets#7", "--emit-verdict-block", "--substrate", "codex", "--timeout", "1500"]);
});

test("a configured per-lens limit reaches sage unchanged (node #613)", async () => {
 const argv = await argvOf({ lensTimeoutSec: 900 });
 expect(argv).toContain("--timeout");
 expect(argv[argv.indexOf("--timeout") + 1]).toBe("900");
});
