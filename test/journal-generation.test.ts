import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FencedError, Journal } from "../src/journal.ts";

const repo = "acme/widgets";

for (const memory of [false, true]) {
 test(`generation guard excludes only the adopting node (memory=${memory})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "generation-"));
  const journal = new Journal(memory ? ":memory:" : join(dir, "journal.db"));
  const other = memory ? journal : new Journal(journal.path);
  try {
   for (const [nodeId, project] of [["7", repo], ["8", repo], ["7", "another/project"]]) {
    journal.insertWorker({ nodeId, repo: project, root: 1, status: "claimed" });
   }
   const row = journal.getWorker("7", repo)!;
   const generation = row.generation;
   let release!: () => void;
   const pending = new Promise<void>(resolve => { release = resolve; });
   const guarded = journal.forWorker("7", repo, generation).withGeneration("7", repo, generation, "adopt", () => pending);
   try {
    expect(other.reserveWorker(row)).toBeNull();
    expect(other.updateReservation("7", repo, generation, { pid: 42 })).toBeFalse();
    expect(() => other.adoptReservation("7", repo, generation, 42)).toThrow(FencedError);
    expect(other.requestStop("7", repo, generation, "stop", new Date())).toBeFalse();
    expect(() => other.beginGeneration("7", repo)).toThrow(FencedError);
    await expect(other.withGeneration("7", repo, generation, "retry", async () => {})).rejects.toThrow(FencedError);
    expect(other.beginGeneration("8", repo)).toBe(generation + 1);
    expect(other.beginGeneration("7", "another/project")).toBe(generation + 1);
   } finally {
    release();
    await guarded;
   }
   await expect(journal.withGeneration("7", repo, generation, "adopt", async () => { throw new Error("failed"); })).rejects.toThrow("failed");
   expect(other.beginGeneration("7", repo)).toBe(generation + 1);
   await expect(journal.withGeneration("7", repo, generation, "stale", async () => {})).rejects.toThrow(FencedError);
   expect(other.requestStop("7", repo, generation + 1, "stop", new Date())).toBeTrue();
  } finally {
   if (other !== journal) other.close();
   journal.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });
}

test("a killed process releases its generation guard", async () => {
 const dir = mkdtempSync(join(tmpdir(), "generation-"));
 const journal = new Journal(join(dir, "journal.db"));
 try {
  journal.insertWorker({ nodeId: "7", repo, root: 1, status: "claimed" });
  const generation = journal.beginGeneration("7", repo);
  const child = Bun.spawn([process.execPath, "-e", `
   import { Journal } from "./src/journal.ts";
   const journal = new Journal(${JSON.stringify(journal.path)});
   await journal.withGeneration("7", "${repo}", ${generation}, "adopt", async () => {
    console.log("held");
    await Bun.sleep(30000);
   });
  `], { stdout: "pipe" });
  try {
   const { value } = await child.stdout.getReader().read();
   expect(new TextDecoder().decode(value).trim()).toBe("held");
   expect(() => journal.beginGeneration("7", repo)).toThrow(FencedError);
  } finally {
   child.kill("SIGKILL");
   await child.exited;
  }
  expect(journal.beginGeneration("7", repo)).toBe(generation + 1);
 } finally {
  journal.close();
  rmSync(dir, { recursive: true, force: true });
 }
});

test("Git holds the guard until it exits if its supervisor dies", async () => {
 const dir = mkdtempSync(join(tmpdir(), "generation-"));
 const journal = new Journal(join(dir, "journal.db"));
 try {
  journal.insertWorker({ nodeId: "7", repo, root: 1, status: "claimed" });
  const generation = journal.beginGeneration("7", repo);
  const child = Bun.spawn([process.execPath, "-e", `
   import { Journal } from "./src/journal.ts";
   import { safeGit } from "./src/git-ops.ts";
   const journal = new Journal(${JSON.stringify(journal.path)});
   await journal.withGeneration("7", "${repo}", ${generation}, "adopt", async guardFd => {
    const hold = "alias.hold=!touch ready; i=0; while test ! -f release && test $i -lt 300; do i=$((i+1)); sleep 0.02; done";
    await safeGit(["-c", hold, "hold"], { cwd: ${JSON.stringify(dir)}, guardFd });
   });
  `]);
  try {
   for (let i = 0; i < 200 && !existsSync(join(dir, "ready")); i++) await Bun.sleep(10);
   expect(existsSync(join(dir, "ready"))).toBeTrue();
   child.kill("SIGKILL");
   await child.exited;
   expect(() => journal.beginGeneration("7", repo)).toThrow(FencedError);
  } finally {
   writeFileSync(join(dir, "release"), "");
   await child.exited;
  }
  const row = journal.getWorker("7", repo)!;
  for (let i = 0; i < 200; i++) {
   if (journal.reserveWorker(row) !== null) break;
   await Bun.sleep(10);
  }
  expect(journal.getWorker("7", repo)?.generation).toBe(generation + 1);
 } finally {
  journal.close();
  rmSync(dir, { recursive: true, force: true });
 }
});
