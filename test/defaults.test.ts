import { describe, expect, test } from "bun:test";
import { defaultsFromBody, defaultsFromMessages, defaultsSection } from "../src/defaults.ts";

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
