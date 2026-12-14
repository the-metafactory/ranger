import { describe, expect, test } from "bun:test";
import { ablationPathFromMessages, ablationRows, ablationSection, defaultsFromBody, defaultsFromMessages, defaultsSection } from "../src/defaults.ts";

describe("defaults taken by a worker", () => {
 test("Default: lines in commit messages are read once each, in order", () => {
  const log = "Build the card\n\nDefault: sort by date, because the prototype does\n- Default: 20 rows, because one screen\n\nFix\n\nDefault: sort by date, because the prototype does\nNot a Default: line\n";
  expect(defaultsFromMessages(log)).toEqual(["sort by date, because the prototype does", "20 rows, because one screen"]);
  expect(defaultsFromMessages("no defaults here")).toEqual([]);
 });

 test("the PR body section round-trips into the receipt, and an empty list adds nothing", () => {
  const defaults = ["sort by `date`", "20 rows"];
  const body = ["Implements node 1", ...defaultsSection(defaults), "", "## Other", "- not a default"].join("\n");
  expect(defaultsFromBody(body)).toEqual({ listed: ["sort by 'date'", "20 rows"], dropped: 0 });
  expect(defaultsSection([])).toEqual([]);
  expect(defaultsFromBody("Implements node 1\n- a list item")).toEqual({ listed: [], dropped: 0 });
 });

 test("a long default survives whole, with no ellipsis", () => {
  const long = `pick the cache key, because upstream ${"never reuses a key across tenants and ".repeat(15)}so this is safe`;
  expect(long.length).toBeGreaterThan(300);
  const [read] = defaultsFromMessages(`Default: ${long}`);
  expect(read).toBe(long);
  const body = defaultsSection([read]).join("\n");
  expect(body).toContain(`- ${long}`);
  expect(body).not.toContain("…");
  expect(defaultsFromBody(body).listed).toEqual([long]);
 });

 test("over the budget, whole bullets are dropped and counted, never cut", () => {
  const sentence = (n: number) => `choice ${n}, because ${"x".repeat(900)}.`;
  const defaults = [1, 2, 3, 4, 5].map(sentence);
  const section = defaultsSection(defaults);
  const bullets = section.filter((l) => l.startsWith("- "));
  expect(bullets).toEqual([1, 2, 3].map((n) => `- ${sentence(n)}`));
  expect(section.join("\n")).toContain("2 more defaults not listed here; see the commit messages.");
  expect(defaultsFromBody(section.join("\n"))).toEqual({ listed: [1, 2, 3].map(sentence), dropped: 2 });
 });
});

const REPORT = [
 "# Ablation report", "", "- Task set: /private/place/tasks.json", "", "## Variants", "",
 "| Variant | Status | Tasks | Runs | Mean score | Min to max | Side effects | Worker tokens | Judge tokens | Wall time (s) | Cost (USD) |",
 "|---|---|---|---|---|---|---|---|---|---|---|",
 "| old | scored | 3 | 6 | 0.73 | 0.40 to 1.00 | 7 | 1 | 2 | 213.0 | 1.1686 |",
 "| new | scored | 3 | 6 | 1.00 | 1.00 to 1.00 | 0 | 1 | 2 | 201.2 | 0.8058 |",
 "| none | could-not-run | 3 | 6 | n/a | n/a | 0 | 1 | 2 | 1.0 | unmeasured |",
 "", "## Runs", "", "| Variant | Task | Repeat | Score | Unmet criteria | Side effects from the transcript |", "|---|---|---|---|---|---|", "| old | secret-task | 1 | 0.40 | private text | rm x |",
].join("\n");

describe("ablation section of the PR body", () => {
 test("per-variant numbers are copied from the report, and nothing else", () => {
  const out = ablationSection(REPORT).join("\n");
  expect(out).toContain("## Ablation");
  expect(out).toContain("- `old`: status scored, 6 runs, mean score 0.73, cost USD 1.1686");
  expect(out).toContain("- `new`: status scored, 6 runs, mean score 1.00, cost USD 0.8058");
  expect(out).toContain("- `none`: status could-not-run, 6 runs, mean score n/a, cost USD unmeasured");
  expect(out).not.toContain("secret-task");
  expect(out).not.toContain("/private");
 });

 test("no report, or one without a Variants table, says so", () => {
  expect(ablationSection(undefined).join("\n")).toContain("No ablation report found.");
  expect(ablationSection("# nothing").join("\n")).toContain("No ablation report found.");
  expect(ablationRows("# nothing")).toEqual([]);
 });

 test("the report path comes from an Ablation: line in the commit messages, the last one winning", () => {
  expect(ablationPathFromMessages("Build\n\nAblation: a/report.md\nAblation: `b/report.md`\n")).toBe("b/report.md");
  expect(ablationPathFromMessages("Build\n\nDefault: x")).toBeUndefined();
 });
});
