import { expect, test } from "bun:test";
import { reportedCommit } from "./probes/codex-response.ts";

test("a repeated prompt cannot stand in for a successful commit tool result", () => {
 const result = { type: "function_call_output", call_id: "call_probe", output: "Output:\nCOMMIT_CONFIRMED\n" };
 expect(reportedCommit([{ type: "message", content: "COMMIT_CONFIRMED" }])).toBe(false);
 expect(reportedCommit([{ ...result, call_id: "other" }])).toBe(false);
 expect(reportedCommit([{ ...result, output: "failed" }])).toBe(false);
 expect(reportedCommit([result])).toBe(true);
});
