import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sageReview } from "../src/review.ts";
import { runNode } from "../src/worker.ts";
import { fixturesBin, restoreEnv, rig, type Rig } from "./implement-rig.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(() => {
 for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
 for (const r of rigs.splice(0)) {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
 }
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

test("the implement lane hands the configured per-lens limit to sage (node #613)", async () => {
 const r = await rig({});
 rigs.push(r);
 r.ctx.config.workers.sageLensTimeoutSec = 900;
 const scripted = r.ctx.reviewer;
 const seen: (number | undefined)[] = [];
 r.ctx.reviewer = async (repo, pr, token, opts) => {
  seen.push(opts.lensTimeoutSec);
  if (scripted === undefined) throw new Error("rig reviewer missing");
  return scripted(repo, pr, token, opts);
 };

 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("awaiting-merge");
 expect(seen).toEqual([900]);
}, 60_000);
