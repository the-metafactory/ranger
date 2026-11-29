import { expect, test } from "bun:test";
import { operatorPushHistoryRefusal } from "../src/github.ts";

const saved = "1".repeat(40), middle = "2".repeat(40), head = "3".repeat(40);
const range = { repo: "acme/widgets", branch: "node/20", from: saved, to: head, operator: "Alice" };
const push = (before: string, after: string, actor = "alice") => ({
 before, after, ref: "refs/heads/node/20", activity_type: "force_push", actor: { login: actor, type: "User" },
});

test("two authenticated pushes join the exact branch head to the checkpoint", () => {
 expect(operatorPushHistoryRefusal(range, [push(middle, head), push(saved, middle), push("0".repeat(40), saved, "bot")])).toBeNull();
});

test.each([
 { rows: [], reason: "ended" },
 { rows: [push(saved, head), push(middle, saved), push(saved, middle, "other")], reason: "ambiguous" },
 { rows: [push(middle, head), push(saved, middle, "other")], reason: "other" },
 { rows: [push(middle, head), push(saved, head)], reason: "expected refs/heads" },
 { rows: [push(saved, middle)], reason: "expected refs/heads" },
 { rows: [{ ...push(saved, head), ref: "refs/heads/wrong" }], reason: "wrong" },
 { rows: [{ ...push(saved, head), activity_type: "branch_creation" }], reason: "branch_creation" },
 { rows: [{ ...push(saved, head), actor: null }], reason: "incomplete" },
 { rows: [push(middle, head), push(head, middle)], reason: "cyclic" },
])("push evidence fails closed for $reason", ({ rows, reason }) => {
 expect(operatorPushHistoryRefusal(range, rows)).toContain(reason);
});
