import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { Journal } from "../src/journal.ts";
import { activeRecovery, nodeRecoveryScope, recordRecovery } from "../src/recovery.ts";
import { classifyReason } from "../src/serve-parked.ts";
import { runNode } from "../src/worker.ts";
import { restoreEnv, rig, type Rig } from "./implement-rig.ts";

const REPO = "acme/widgets";
const scope = nodeRecoveryScope(REPO, "20");
const rigs: Rig[] = [];
afterEach(() => {
 for (const r of rigs.splice(0)) { r.journal.close(); rmSync(r.dir, { recursive: true, force: true }); }
 restoreEnv();
});

async function parkAtTheCap(recovering: boolean) {
 const r = await rig({ blockers: [2, 1] });
 rigs.push(r);
 if (recovering) {
  recordRecovery(r.journal, scope, { kind: "infrastructure", operation: "earlier-outage", evidence: "the host was down", action: "restore the host" }, { now: new Date("2026-01-01T00:00:00Z") });
 }
 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("parked");
 expect(outcome.detail).toContain("1 blocker(s) and 0 major(s) remain after 2 sage round(s)");
 return r;
}

const shown = (journal: Journal) => {
 const row = journal.getWorker("20", REPO)!;
 return classifyReason(row, journal.listEvents(REPO, 500, "20"), [], 2, activeRecovery(journal, scope));
};

test("a review-cap park is shown as a review cap", async () => {
 const r = await parkAtTheCap(false);
 expect(shown(r.journal).class).toBe("review cap");
}, 60_000);

test("a review-cap park during a recovery is shown as a review cap, also after a resume that is refused", async () => {
 const r = await parkAtTheCap(true);
 expect(r.journal.getWorker("20", REPO)?.outcome).toMatch(/^human recovery .*evidence: 1 blocker\(s\) and 0 major\(s\) remain/);
 const reason = shown(r.journal);
 expect(reason.class).toBe("review cap");
 expect(reason.detail).toContain("resume-node --reset-recovery");
 const parked = r.journal.getWorker("20", REPO)!;
 expect((await runNode("20", r.ctx)).status).toBe("parked");
 expect(r.journal.getWorker("20", REPO)).toMatchObject({ outcome: parked.outcome, parkReason: parked.parkReason });
 expect(shown(r.journal).class).toBe("review cap");
}, 60_000);
