import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkerDatabase } from "../src/remote-test/worker-ledger.ts";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { place, type Report } from "./placement-reservation.ts";

type Outcome = Awaited<ReturnType<typeof place>>;
function assertReserved(result: Outcome | undefined): asserts result is Extract<Outcome, { kind: "reserved" }> {
 if (result?.kind !== "reserved") throw Error(`Expected reservation, received ${JSON.stringify(result)}`);
}

let root: string, a: Report, b: Report;
beforeEach(async () => {
 root = await realpath(await mkdtemp(join(tmpdir(), "placement-")));
 const machine = async (id: string) => ({ id, directory: await mkdtemp(join(root, id)), freshUntil: 30 });
 [a, b] = await Promise.all([machine("a"), machine("b")]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("a named and an automatic request race for a single slot and the loser sees busy", async () => {
 const outcomes = await Promise.all([
  place(root, [a], { attempt: "named", target: "a" }),
  place(root, [a], { attempt: "automatic", target: "auto" }),
 ]);
 const winner = outcomes.find(result => result.kind === "reserved");
 assertReserved(winner);
 expect(winner.id).toBe("a");
 expect(outcomes.find(result => result.kind === "refused")).toEqual({ kind: "refused", reasons: ["a: busy"] });
 await winner.release();
 expect((await place(root, [a], { attempt: "next", target: "a" })).kind).toBe("reserved");
});

test("two automatic callers with the same preferred candidate split across two slots", async () => {
 const results = await Promise.all(["left", "right"].map(attempt => place(root, [a, b], { attempt, target: "auto", prefer: "b" })));
 expect(results.map(r => r.kind === "reserved" && r.id).sort()).toEqual(["a", "b"]);
 const named = await place(root, [a, b], { attempt: "named", target: "b" });
 expect(named).toEqual({ kind: "refused", reasons: ["b: busy"] });
});

test("expired observation and expired request cannot launch or displace an active owner", async () => {
 const request = { attempt: "one", target: "a" };
 const winner = await place(root, [a], request, { now: () => 9, expires: 10 });
 assertReserved(winner);
 expect(await place(root, [a, b], { ...request, attempt: "late" }, { now: () => 10, expires: 10 })).toEqual({ kind: "refused", reasons: ["expired"] });
 expect(await place(root, [a, b], { ...request, attempt: "other" }, { now: () => 11 })).toEqual({ kind: "refused", reasons: ["a: busy"] });
 await winner.release();
 expect(await place(root, [a, b], { ...request, attempt: "stale" }, { now: () => 30 })).toEqual({ kind: "refused", reasons: ["a: stale"] });
});

test("exclusions win and a manual target requires an explicit request", async () => {
 const manual = { ...b, manual: true };
 const auto = { attempt: "auto", target: "auto", exclude: ["a"], prefer: "b" };
 expect(await place(root, [a, manual], auto)).toEqual({ kind: "refused", reasons: ["b: manual", "a: excluded"] });
 expect(await place(root, [a, manual], { ...auto, target: "a" })).toEqual({ kind: "refused", reasons: ["a: excluded"] });
 expect((await place(root, [a, manual], { ...auto, target: "b" })).kind).toBe("reserved");
});

test("executor-only slots cannot detect duplicate deliveries to different machines", async () => {
 const slots = await Promise.all([a, b].map(report => acquireCapacity(report.directory)));
 expect(slots.filter(Boolean)).toHaveLength(2);
 await Promise.all(slots.map(slot => slot!.release()));
});

test("one durable binding makes cross-machine duplicates lookup-only even after release", async () => {
 const request = { attempt: "same-generation", target: "auto" };
 const bothHeld = Promise.withResolvers<boolean>();
 const held = new Set<string>();
 const acquire: typeof acquireCapacity = async directory => {
  if (!directory) throw Error("Missing executor directory");
  const slot = await acquireCapacity(directory);
  if (!slot) throw Error("Independent executor already occupied");
  held.add(directory);
  if (held.size === 2) bothHeld.resolve(true);
  await bothHeld.promise;
  return slot;
 };
 const results = await Promise.all([a, b].map(report => place(root, [report], request, { acquire })));
 expect(held).toEqual(new Set([a.directory, b.directory]));
 const winner = results.find(result => result.kind === "reserved");
 assertReserved(winner);
 const replay = { kind: "lookup", id: winner.id } as const;
 expect(results.find(r => r.kind === "lookup")).toEqual(replay);
 const [owner, loser] = winner.id === a.id ? [a, b] : [b, a];
 expect(await acquireCapacity(owner.directory)).toBeNull();
 const released = await acquireCapacity(loser.directory);
 expect(released).not.toBeNull();
 await released!.release();
 await winner.release();
 expect(await place(root, [a, b], request)).toEqual(replay);
 expect(await place(root, [a, b], { ...request, target: "b" })).toEqual({ kind: "refused", reasons: ["identity conflict"] });
 for (const report of [a, b]) {
  const available = await acquireCapacity(report.directory);
  expect(available).not.toBeNull();
  await available!.release();
 }
});

function advanceAfterAcquisition() {
 let tick = 9;
 return {
  now: () => tick,
  acquire: async (directory: string | undefined) => {
   const slot = await acquireCapacity(directory);
   tick = 10;
   return slot;
  },
 };
}

test("a deadline crossed during reservation releases the unused slot without binding", async () => {
 const request = { attempt: "boundary", target: "a" };
 const result = await place(root, [a], request, { ...advanceAfterAcquisition(), expires: 10 });
 expect(result).toEqual({ kind: "refused", reasons: ["expired"] });
 expect((await place(root, [a], request, { now: () => 9, expires: 10 })).kind).toBe("reserved");
});

test("automatic selection breaks ties by ID and can prefer a different machine", async () => {
 const preferred = await place(root, [a, b], { attempt: "preferred", target: "auto", prefer: "b" });
 assertReserved(preferred);
 expect(preferred.id).toBe("b");
 await preferred.release();
 const stable = await place(root, [{ ...b, id: "Z" }, a], { attempt: "stable", target: "auto" });
 assertReserved(stable);
 expect(stable.id).toBe("Z");
 await stable.release();
});

test("same-slot duplicates see busy before binding and lookup once the winner binds", async () => {
 const request = { attempt: "duplicate", target: "a" };
 const duplicate = await place(root, [a], request, { acquire: async directory => {
  const winner = await place(root, [a], request, { acquire: async path => {
   const pending = await acquireCapacity(path);
   expect(await place(root, [a], request)).toEqual({ kind: "refused", reasons: ["a: busy"] });
   return pending;
  } });
  assertReserved(winner);
  const slot = await acquireCapacity(directory);
  expect(slot).toBeNull();
  await winner.release();
  return slot;
 } });
 expect(duplicate).toEqual({ kind: "lookup", id: "a" });
});

test("expiry during a competing reservation returns the existing assignment", async () => {
 const request = { attempt: "crossing", target: "auto" };
 let tick = 9;
 const result = await place(root, [a], request, {
  now: () => tick, expires: 10,
  acquire: async directory => {
   const winner = await place(root, [b], request, { now: () => tick, expires: 10 });
   assertReserved(winner);
   await winner.release();
   tick = 10;
   return acquireCapacity(directory);
  },
 });
 expect(result).toEqual({ kind: "lookup", id: "b" });
 expect((await place(root, [a], { attempt: "next", target: "a" }, { now: () => tick })).kind).toBe("reserved");
});

test("a rejected assignment insert releases its capacity and propagates the failure", async () => {
 await place(root, [], { attempt: "initialize", target: "auto" });
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  db.run("CREATE TRIGGER fail BEFORE INSERT ON assignment WHEN NEW.attempt='bad' BEGIN SELECT RAISE(ABORT,'insert failed'); END");
 } finally { db.close(); }
 await expect(place(root, [a], { attempt: "bad", target: "a" })).rejects.toThrow("insert failed");
 expect((await place(root, [a], { attempt: "next", target: "a" })).kind).toBe("reserved");
});

test("equivalent exclusion sets replay the original assignment", async () => {
 const request = { attempt: "ordered", target: "auto", exclude: ["laptop", "b"] };
 const winner = await place(root, [a, b], request);
 assertReserved(winner);
 await winner.release();
 expect(await place(root, [a, b], { ...request, exclude: ["b", "laptop", "b"] })).toEqual({ kind: "lookup", id: "a" });
 expect(await place(root, [a, b], { ...request, exclude: ["a"] })).toEqual({ kind: "refused", reasons: ["identity conflict"] });
});

test("automatic placement releases a candidate that goes stale while reserving", async () => {
 const result = await place(root, [{ ...a, freshUntil: 10 }, b], { attempt: "aged", target: "auto" }, advanceAfterAcquisition());
 assertReserved(result);
 expect(result.id).toBe("b");
 const available = await acquireCapacity(a.directory);
 expect(available).not.toBeNull();
 await available!.release();
 await result.release();
});
