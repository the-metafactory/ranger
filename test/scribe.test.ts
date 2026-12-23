import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import * as exec from "../src/exec.ts";
import { runCmd } from "../src/exec.ts";
import { GraphAddUnattached, graphAdd, graphLink, GraphWriteError, type AddSpec } from "../src/graph-write.ts";
import { closeResolution, scribeAfterMerge, scribeIscLine, type ImplementContext } from "../src/implement.ts";
import type { RecordedReview } from "../src/pass-ledger.ts";
import { FencedError, Journal } from "../src/journal.ts";
import {
 assertFilable,
 blockedPrerequisiteSpec,
 codeCommentSpec,
 commentSyntax,
 fileBlockedPrerequisite,
 landminesInDiff,
 lineHasMarkerComment,
 parkIdentity,
 scribeFile,
 scribeKey,
 ScribeError,
 splitOutOfReviewSpec,
 type ScribeGraph,
} from "../src/scribe.ts";
import { openDb } from "../src/store/db.ts";
import { seedLegacyRoots } from "../src/store/legacy-roots.ts";
import { baseConfigLines, commitVsaToOrigin, createCanonicalRepo, GIT_ENV } from "./support.ts";

const MAP = { repo: "acme/widgets", root: 9 };
const SPEC: AddSpec = { title: "Do the thing", autonomy: "propose", kind: "build", labels: ["orienteer:build"], checkpoint: "thing-done" };

interface FakeNode {
 parent: string | null;
 blockedBy: string[];
 autonomy: string;
 checkpointId?: string;
 status?: string;
 body?: string;
}

/** A tracker the Scribe writes to; flags reproduce the documented partial-write shapes. */
function fakeGraph() {
 const nodes = new Map<string, FakeNode>();
 const calls: string[] = [];
 const state = { next: 300, unattach: false, dropEdges: false, mintCheckpoint: undefined as string | undefined, addFails: null as Error | null, linkIgnores: false };
 const graph: ScribeGraph = {
  add: async (parent, spec) => {
   calls.push(`add ${parent}`);
   if (state.addFails !== null) throw state.addFails;
   const node = String(state.next++);
   nodes.set(node, {
    parent: state.unattach ? null : parent,
    blockedBy: state.dropEdges ? [] : [...(spec.blockedBy ?? [])],
    autonomy: spec.autonomy,
    checkpointId: state.mintCheckpoint ?? spec.checkpoint,
    ...(spec.body === undefined ? {} : { body: spec.body }),
   });
   if (state.unattach) throw new GraphAddUnattached(`created ${node} but left it unattached`, node, parent);
   return { node };
  },
  link: async (node, parent, blockedBy) => {
   calls.push(`link ${node} ${parent} [${blockedBy.join(",")}]`);
   const n = nodes.get(node)!;
   if (state.linkIgnores) return;
   n.parent = parent;
   n.blockedBy = [...new Set([...n.blockedBy, ...blockedBy])];
  },
  node: async (id) => {
   calls.push(`node ${id}`);
   const n = nodes.get(id);
   if (n === undefined) throw new Error(`no node ${id}`);
   return {
    ...(n.parent === null ? {} : { parent: { id: n.parent } }),
    blockedBy: n.blockedBy.map((b) => ({ id: b, status: "open" })),
    status: n.status ?? "open",
    node: { id, title: "", kind: "build", autonomy: n.autonomy, ...(n.checkpointId === undefined ? {} : { checkpointId: n.checkpointId }) },
   };
  },
 };
 return { graph, nodes, calls, state };
}

function memoryJournal(dir: string): Journal {
 return new Journal(join(dir, "journal.sqlite"), openDb(":memory:", (db) => seedLegacyRoots(db, [], {})));
}

describe("blockedPrerequisiteSpec: a ruling gap", () => {
 test("a ruling is filed as a decision node, a code gap as a propose build", () => {
  const node = { id: "24", title: "Add the desk adapter" };
  const ruling = blockedPrerequisiteSpec(node, { reason: "No budget.", resume: "the principal records a budget.", ruling: true });
  expect(ruling).toMatchObject({ kind: "decision", autonomy: "approve", labels: ["orienteer:decision"] });
  const code = blockedPrerequisiteSpec(node, { reason: "No SDK.", resume: "publish one." });
  expect(code).toMatchObject({ kind: "build", autonomy: "propose", labels: ["orienteer:build"] });
 });
});

describe("the Scribe's rules (design §6, node #24)", () => {
 test("refuses auto, a blank checkpoint, the map root and a blocker that is the parent", () => {
  expect(() => assertFilable(MAP, "24", { ...SPEC, autonomy: "auto" })).toThrow(/propose at minimum/);
  expect(() => assertFilable(MAP, "24", { ...SPEC, checkpoint: "  " })).toThrow(/without a checkpoint/);
  expect(() => assertFilable(MAP, "9", SPEC)).toThrow(/on the map root #9/);
  expect(() => assertFilable(MAP, "24", { ...SPEC, blockedBy: ["24"] })).toThrow(/blocked by its own parent/);
  expect(() => assertFilable(MAP, "24", { ...SPEC, autonomy: "approve", blockedBy: ["12"] })).not.toThrow();
 });

 test("graphAdd passes the blocking edges, graphLink wires missing ones before the parent", async () => {
  const seen: string[][] = [];
  const spy = spyOn(exec, "runCmd").mockImplementation(async (cmd, args, opts) => {
   expect(cmd).toBe("soma");
   expect(opts?.env?.GH_TOKEN).toBe("ghp_machine");
   seen.push(args);
   return args[1] === "add"
    ? { code: 0, stdout: JSON.stringify({ repo: "acme/widgets", node: "300", parent: "24", blockedBy: ["12"] }), stderr: "" }
    : { code: 0, stdout: JSON.stringify({ node: "300", parent: "24", parentStatus: "already" }), stderr: "" };
  });
  try {
   expect(await graphAdd("acme/widgets", "24", { ...SPEC, blockedBy: ["12", "13"] }, "ghp_machine")).toEqual({ repo: "acme/widgets", node: "300", parent: "24", existing: false });
   await graphLink("acme/widgets", "300", "24", "ghp_machine", { blockedBy: ["13"] });
   expect(seen[0].join(" ")).toContain("--blocked-by 12 --blocked-by 13 --over-budget");
   expect(seen[1]).toEqual(["graph", "link", "300", "--blocked-by", "13", "--parent", "24", "--repo", "github:github.com/acme/widgets", "--json"]);
  } finally {
   spy.mockRestore();
  }
 });
});

describe("scribeFile: add, record, re-read, repair", () => {
 let dir: string;
 let journal: Journal;
 beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ranger-scribe-test-"));
  journal = memoryJournal(dir);
 });
 afterEach(() => {
  journal.close();
  rmSync(dir, { recursive: true, force: true });
 });
 const filing = (spec: AddSpec = SPEC) => ({ map: MAP, parent: "24", provenance: "split-out-of-review" as const, spec });
 const record = () => JSON.parse(journal.getHealth(scribeKey(MAP, "24", "split-out-of-review"))!);

 test("files below the spawning node, re-reads it, and files nothing the second time", async () => {
  const { graph, nodes, calls } = fakeGraph();
  expect(await scribeFile(graph, journal, filing({ ...SPEC, blockedBy: ["12"] }))).toEqual({ node: "300", added: true });
  expect(nodes.get("300")).toMatchObject({ parent: "24", blockedBy: ["12"], autonomy: "propose", checkpointId: "thing-done" });
  expect(record()).toEqual({ node: "300", parent: "24", verified: true });
  expect(calls).toEqual(["add 24", "node 300"]);
  expect(await scribeFile(graph, journal, filing())).toEqual({ node: "300", added: false });
  expect(calls).toHaveLength(2);
 });

 test("an add that leaves the node unattached is linked below its parent, not added again", async () => {
  const { graph, nodes, calls, state } = fakeGraph();
  state.unattach = true;
  expect(await scribeFile(graph, journal, filing())).toEqual({ node: "300", added: true });
  expect(nodes.get("300")?.parent).toBe("24");
  expect(calls).toEqual(["add 24", "node 300", "link 300 24 []", "node 300"]);
 });

 test("a blocking edge the re-read does not show is wired with link", async () => {
  const { graph, nodes, calls, state } = fakeGraph();
  state.dropEdges = true;
  await scribeFile(graph, journal, filing({ ...SPEC, blockedBy: ["12", "13"] }));
  expect(nodes.get("300")?.blockedBy).toEqual(["12", "13"]);
  expect(calls).toContain("link 300 24 [12,13]");
 });

 test("wiring the link cannot repair fails the filing, and the retry re-reads the recorded node", async () => {
  const { graph, calls, state } = fakeGraph();
  state.unattach = true;
  state.linkIgnores = true;
  await expect(scribeFile(graph, journal, filing())).rejects.toThrow(/re-read shows its parent is none, not #24/);
  expect(record()).toEqual({ node: "300", parent: "24" });
  state.linkIgnores = false;
  expect(await scribeFile(graph, journal, filing())).toEqual({ node: "300", added: false });
  expect(calls.filter((c) => c.startsWith("add"))).toHaveLength(1);
 });

 test("a checkpoint other than the one filed fails the filing: no verb changes it", async () => {
  const { graph, state } = fakeGraph();
  state.mintCheckpoint = "something-else";
  await expect(scribeFile(graph, journal, filing())).rejects.toThrow(ScribeError);
  await expect(scribeFile(graph, journal, filing())).rejects.toThrow(/checkpoint is something-else, not thing-done/);
 });

 test("a fence that throws stops the filing before the add", async () => {
  const { graph, calls } = fakeGraph();
  await expect(scribeFile(graph, journal, filing(), () => { throw new FencedError("superseded"); })).rejects.toThrow(FencedError);
  expect(calls).toEqual([]);
  expect(journal.getHealth(scribeKey(MAP, "24", "split-out-of-review"))).toBeNull();
 });

 test("a refused filing writes nothing", async () => {
  const { graph, calls } = fakeGraph();
  await expect(scribeFile(graph, journal, { ...filing(), parent: "9" })).rejects.toThrow(/map root/);
  expect(calls).toEqual([]);
 });
});

describe("a blocked park's prerequisite (node #514)", () => {
 let dir: string;
 let journal: Journal;
 beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ranger-prerequisite-test-"));
  journal = memoryJournal(dir);
 });
 afterEach(() => {
  journal.close();
  rmSync(dir, { recursive: true, force: true });
 });

 const REPORT = {
  reason: "Node #3358 is blocked The desk adapter has no session read.",
  resume: "open node #3459 or an equivalent session-read release is published",
 };
 const park = (parent: string | null = "5") => ({
  map: MAP,
  node: { id: "24", title: "Add the desk adapter", ...(parent === null ? {} : { parent: { id: parent } }) },
  report: REPORT,
 });
 const parked = () => ({ parent: "5", blockedBy: [] as string[], autonomy: "auto" });

 test("files one propose build node below the parked node's parent and blocks the parked node with it", async () => {
  const { graph, nodes, calls } = fakeGraph();
  nodes.set("24", parked());
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto", status: "closed" });
  const filed = await fileBlockedPrerequisite(graph, journal, park());
  expect(filed).toEqual({ kind: "filed", node: "300", added: true });
  expect(nodes.get("300")).toMatchObject({ parent: "5", autonomy: "propose", checkpointId: `blocked-prerequisite-24-${parkIdentity(REPORT.resume)}` });
  expect(nodes.get("24")?.blockedBy).toEqual(["300"]);
  expect(calls).toEqual(["node 3459", "add 5", "node 300", "link 24 5 [300]"]);
  const spec = blockedPrerequisiteSpec({ id: "24", title: "Add the desk adapter" }, REPORT);
  expect(spec.title).toBe("Prerequisite for #24: open node #3459 or an equivalent session-read release is published");
  expect(spec.body).toContain("open node #3459 or an equivalent session-read release is published");
  expect(spec.body).toContain("Node #3358 is blocked The desk adapter has no session read.");
  expect(spec).toMatchObject({ autonomy: "propose", kind: "build", labels: ["orienteer:build"] });
 });

 test("a second pass over the same park files no second node and wires no second edge", async () => {
  const { graph, nodes, calls } = fakeGraph();
  nodes.set("24", parked());
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto", status: "closed" });
  await fileBlockedPrerequisite(graph, journal, park());
  expect(await fileBlockedPrerequisite(graph, journal, park())).toEqual({ kind: "filed", node: "300", added: false });
  expect(calls.filter((c) => c.startsWith("add"))).toHaveLength(1);
  expect(new Set(nodes.get("24")?.blockedBy)).toEqual(new Set(["300"]));
 });

 test("a resume condition naming an open node links that node instead of filing one", async () => {
  const { graph, nodes, calls } = fakeGraph();
  nodes.set("24", parked());
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto" });
  expect(await fileBlockedPrerequisite(graph, journal, park())).toEqual({ kind: "linked", node: "3459" });
  expect(calls).toEqual(["node 3459", "link 24 5 [3459]"]);
  expect(nodes.get("24")?.blockedBy).toEqual(["3459"]);
  expect([...nodes.keys()]).toEqual(["24", "3459"]);
 });

 test("a named repo other than the map's and the parked node itself are filed instead", async () => {
  for (const resume of ["the-metafactory/cortex#3459 is open", "own node #24 closes", "another repo: acme/other#12"]) {
   const { graph, nodes, calls } = fakeGraph();
   const once = memoryJournal(dir);
   try {
    nodes.set("24", parked());
    nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto" });
    expect(await fileBlockedPrerequisite(graph, once, { ...park(), report: { ...REPORT, resume } })).toMatchObject({ kind: "filed", added: true });
   } finally {
    once.close();
   }
   expect(calls.filter((c) => c.startsWith("add"))).toHaveLength(1);
   expect(nodes.get("24")?.blockedBy).toEqual(["300"]);
  }
 });

 test("a resume condition naming a node whose read fails files nothing instead of a duplicate", async () => {
  const fake = fakeGraph();
  fake.nodes.set("24", parked());
  fake.nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto" });
  const unreadable: ScribeGraph = {
   ...fake.graph,
   node: async (id) => {
    if (id === "3459") throw new Error("soma graph node 3459 (acme/widgets) failed (exit 1): HTTP 502");
    return fake.graph.node(id);
   },
  };
  await expect(fileBlockedPrerequisite(unreadable, journal, park())).rejects.toThrow(/HTTP 502/);
  expect(fake.calls.filter((c) => c.startsWith("add"))).toEqual([]);
  expect([...fake.nodes.keys()]).toEqual(["24", "3459"]);
  expect(journal.getHealth(scribeKey(MAP, "24", "blocked-prerequisite", parkIdentity(REPORT.resume)))).toBeNull();
 });

 test("a resumed worker reporting a different gap files its own prerequisite beside the first", async () => {
  const { graph, nodes, calls } = fakeGraph();
  nodes.set("24", parked());
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto", status: "closed" });
  const first = await fileBlockedPrerequisite(graph, journal, park());
  const again = await fileBlockedPrerequisite(graph, journal, park());
  const other = { ...park(), report: { reason: REPORT.reason, resume: "a Myelin release exports the session reader" } };
  expect(await fileBlockedPrerequisite(graph, journal, other)).toEqual({ kind: "filed", node: "301", added: true });
  expect(await fileBlockedPrerequisite(graph, journal, other)).toEqual({ kind: "filed", node: "301", added: false });
  expect(first).toEqual({ kind: "filed", node: "300", added: true });
  expect(again).toEqual({ kind: "filed", node: "300", added: false });
  expect(calls.filter((c) => c.startsWith("add"))).toEqual(["add 5", "add 5"]);
  expect(nodes.get("24")?.blockedBy).toEqual(["300", "301"]);
  expect(nodes.get("301")?.checkpointId).toBe(`blocked-prerequisite-24-${parkIdentity("a Myelin release exports the session reader")}`);
  expect(nodes.get("301")?.checkpointId).not.toBe(nodes.get("300")?.checkpointId);
 });

 test("a report naming no resume condition files nothing", async () => {
  const { graph, nodes, calls } = fakeGraph();
  nodes.set("24", parked());
  expect(await fileBlockedPrerequisite(graph, journal, { ...park(), report: { reason: "no SDK", resume: "" } })).toEqual({ kind: "none" });
  expect(calls).toEqual([]);
 });

 test("a parked node below the map root is filed below itself: ranger never files on the root", async () => {
  const { graph, nodes } = fakeGraph();
  nodes.set("24", { parent: "9", blockedBy: [], autonomy: "auto" });
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto", status: "closed" });
  expect(await fileBlockedPrerequisite(graph, journal, park("9"))).toMatchObject({ kind: "filed", node: "300" });
  expect(nodes.get("300")?.parent).toBe("24");
  expect(nodes.get("24")?.blockedBy).toEqual(["300"]);
 });

 test("a parked node below no parent cannot be wired, and a fenced supervisor writes nothing", async () => {
  const { graph, nodes } = fakeGraph();
  nodes.set("24", parked());
  nodes.set("3459", { parent: "9", blockedBy: [], autonomy: "auto", status: "closed" });
  await expect(fileBlockedPrerequisite(graph, journal, park(null))).rejects.toThrow(/sits below no parent/);
  await expect(fileBlockedPrerequisite(graph, journal, park(), () => { throw new FencedError("superseded"); })).rejects.toThrow(FencedError);
  expect(journal.getHealth(scribeKey(MAP, "24", "blocked-prerequisite", parkIdentity(REPORT.resume)))).toBeNull();
 });
});

describe("landminesInDiff", () => {
 test("finds marker comments the diff adds, with the new file's line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-landmine-test-"));
  try {
   const git = (args: string[]) => runCmd("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV } });
   await git(["init", "-b", "main"]);
   writeFileSync(join(dir, "a.ts"), "one\ntwo\n// TODO: old one\n");
   writeFileSync(join(dir, "gone.ts"), "// FIXME: leaves with the file\n");
   await git(["add", "-A"]);
   await git(["commit", "-m", "base"]);
   writeFileSync(join(dir, "a.ts"), "one\n// FIXME: new one\ntwo\n// TODO: old one\nconst s = \"TODO not a comment\";\n");
   writeFileSync(join(dir, "b.py"), "x = 1\n# HACK until the API lands\n");
   writeFileSync(join(dir, "c.md"), "++ text\n<!-- XXX: check this -->\n# TODO\n* FIXME the list item\n");
   writeFileSync(join(dir, "d.ts"), 'const help = "Use // TODO to mark pending work";\nconst example = " // TODO: example only";\n');
   writeFileSync(join(dir, "notes.txt"), "// TODO: unknown language\n");
   rmSync(join(dir, "gone.ts"));
   await git(["add", "-A"]);
   await git(["commit", "-m", "change"]);
   const diff = await git(["diff", "--unified=0", "HEAD^1", "HEAD"]);
   expect(landminesInDiff(diff.stdout)).toEqual([
    { path: "a.ts", line: 2, text: "// FIXME: new one" },
    { path: "b.py", line: 2, text: "# HACK until the API lands" },
    { path: "c.md", line: 2, text: "<!-- XXX: check this -->" },
   ]);
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 });
});

describe("lineHasMarkerComment: comments only, read in the file's language", () => {
 const ts = commentSyntax("src/a.ts")!;
 test.each([
  "// TODO: real",
  "/// FIXME doc comment",
  "foo(); // HACK after code",
  "foo();// XXX no space",
  "/* TODO block */",
  " * FIXME continuation of a block",
  "/* a */ x = 1; // TODO after a closed block",
  'const s = "a \\" b"; // TODO after an escaped quote',
 ])("finds %p in TypeScript", (line) => expect(lineHasMarkerComment(line, ts)).toBe(true));
 test.each([
  'const help = "Use // TODO to mark pending work";',
  'const example = " // TODO: example only";',
  "const t = `/* FIXME */`;",
  "const c = '// XXX';",
  "// see TODO later",
  "*/ TODO",
  "# TODO not a TS comment",
 ])("ignores %p in TypeScript", (line) => expect(lineHasMarkerComment(line, ts)).toBe(false));
 test("Markdown: only an HTML comment counts, never a heading or list item", () => {
  const md = commentSyntax("docs/README.md")!;
  expect(lineHasMarkerComment("<!-- TODO: fill in -->", md)).toBe(true);
  expect(lineHasMarkerComment("# TODO", md)).toBe(false);
  expect(lineHasMarkerComment("## FIXME list", md)).toBe(false);
  expect(lineHasMarkerComment("* TODO item", md)).toBe(false);
  expect(lineHasMarkerComment("Use `// TODO` to mark work", md)).toBe(false);
 });
 test("hash, dash and semicolon leaders start a comment right after code", () => {
  const py = commentSyntax("a/b.py")!;
  expect(lineHasMarkerComment("x = 1  # TODO: real", py)).toBe(true);
  expect(lineHasMarkerComment("x = 1#TODO: remove temporary default", py)).toBe(true);
  expect(lineHasMarkerComment('s = "# TODO in a string"', py)).toBe(false);
  expect(lineHasMarkerComment("x = 1#TODO", commentSyntax("a.rb")!)).toBe(true);
  expect(lineHasMarkerComment("all:#TODO", commentSyntax("Makefile")!)).toBe(true);
  expect(lineHasMarkerComment("-- HACK", commentSyntax("q.sql")!)).toBe(true);
  expect(lineHasMarkerComment("x--TODO", commentSyntax("q.sql")!)).toBe(true);
  expect(lineHasMarkerComment(";; FIXME", commentSyntax("init.el")!)).toBe(true);
  expect(lineHasMarkerComment("(f x);TODO", commentSyntax("a.clj")!)).toBe(true);
 });
 test("shell, YAML and INI leaders inside a word are text, not a comment", () => {
  const sh = commentSyntax("x.sh")!;
  expect(lineHasMarkerComment("echo a#TODO", sh)).toBe(false);
  expect(lineHasMarkerComment("echo a # TODO: real", sh)).toBe(true);
  expect(lineHasMarkerComment("# FIXME", sh)).toBe(true);
  expect(lineHasMarkerComment("url: http://x/#TODO", commentSyntax("c.yaml")!)).toBe(false);
  expect(lineHasMarkerComment("RUN make a#TODO", commentSyntax("Dockerfile")!)).toBe(false);
  expect(lineHasMarkerComment("key=a;TODO", commentSyntax("c.ini")!)).toBe(false);
  expect(lineHasMarkerComment("; TODO", commentSyntax("c.ini")!)).toBe(true);
 });
 test("Rust lifetimes do not read as an unterminated string", () => {
  expect(lineHasMarkerComment("fn f(x: &'static str) {} // TODO", commentSyntax("lib.rs")!)).toBe(true);
 });
 test("a file name maps to its syntax; an unknown language has none", () => {
  expect(commentSyntax("Makefile")).toBe(commentSyntax("x.py"));
  expect(commentSyntax("sub/Dockerfile")).toBe(commentSyntax("x.sh"));
  expect(commentSyntax("notes.txt")).toBeNull();
  expect(commentSyntax("LICENSE")).toBeNull();
  expect(commentSyntax(".bashrc")).toBeNull();
 });
});

describe("scribeAfterMerge: the Scribe's pass before the close", () => {
 let dir: string;
 let ctx: ImplementContext;
 let fake: ReturnType<typeof fakeGraph>;
 let mergeSha: string;
 const REVIEW: RecordedReview = { round: 2, sha: "c".repeat(40), blockers: 0, majors: 1, nits: 2, body: "### Major\nguard `x`" };
 const pr = () => ({ iid: 42, webUrl: "https://github.com/acme/widgets/pull/42", mergeCommitSha: mergeSha });
 const events = () => ctx.journal.listEvents(ctx.map.repo, 50).filter((e) => e.kind === "filed").map((e) => e.detail ?? "");

 beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ranger-scribe-merge-test-"));
  const { canonical } = await createCanonicalRepo(dir);
  const git = (args: string[]) => runCmd("git", args, { cwd: canonical, env: { ...process.env, ...GIT_ENV } });
  writeFileSync(join(canonical, "shim.ts"), "export const shim = 1; // TODO: drop once node #30 lands\n");
  await git(["add", "-A"]);
  await git(["commit", "-m", "squash merge"]);
  mergeSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  const configPath = join(dir, "ranger.yaml");
  writeFileSync(configPath, baseConfigLines(dir).join("\n"));
  const { config } = loadConfig(configPath);
  const map = config.maps[0];
  map.root = 9;
  const node = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/data/acme__widgets-node-1.json"), "utf8"));
  fake = fakeGraph();
  ctx = {
   config, map, node, rootNode: node, canonical, worktree: canonical,
   journal: memoryJournal(dir),
   token: "ghp_machine", readOnlyToken: "ghp_principal_read", botIdentity: "ivy-agent",
   branch: "main", generation: 0, ratify: "merge", sessionJournal: join(dir, "session.sqlite"),
   workerRun: async () => ({ code: 0, stdout: "", stderr: "" }),
   scribe: fake.graph,
  };
  ctx.journal.upsertWorker({ root: map.root, nodeId: node.ref.id, repo: map.repo, status: "claimed" });
  ctx.generation = ctx.journal.beginGeneration(node.ref.id, map.repo);
 });
 afterEach(() => {
  ctx.journal.close();
  rmSync(dir, { recursive: true, force: true });
 });

 test("files the review's findings and the merge's marker comments below the node, once", async () => {
  const filings = await scribeAfterMerge(ctx, pr(), REVIEW);
  expect(filings).toEqual({ review: { node: "300" }, landmines: { node: "301", count: 1 } });
  expect(fake.nodes.get("300")).toMatchObject({ parent: "1", autonomy: "propose", checkpointId: "review-findings-1-cccccccc" });
  expect(fake.nodes.get("301")).toMatchObject({ parent: "1", autonomy: "propose", checkpointId: `landmines-1-${mergeSha.slice(0, 8)}` });
  expect(events()).toEqual(expect.arrayContaining([
   "filed the last review's findings as node #300 below #1 (split-out-of-review)",
   "filed 1 marker comment(s) as node #301 below #1 (code-comment-graduated)",
  ]));
  // A resumed close finds both filings in the journal and adds nothing.
  expect(await scribeAfterMerge(ctx, pr(), REVIEW)).toEqual(filings);
  expect(fake.calls.filter((c) => c.startsWith("add"))).toHaveLength(2);
  const receipt = closeResolution(ctx, { ...pr(), headSha: "c".repeat(40), mergedBy: "ivy-agent", state: "merged" } as never, REVIEW, 2,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, filings);
  expect(receipt).toContain("split out as node #300 below this node");
  expect(receipt).toContain("Marker comments: the merge added 1, filed as node #301 below this node.");
 });

 test("the close receipt lists the defaults the PR body recorded", async () => {
  const body = ["Implements node 1", "", "## Defaults taken", "", "Overturn one.", "", "- a grey badge, because it matches the card"].join("\n");
  const receipt = closeResolution(ctx, { ...pr(), body, headSha: "c".repeat(40), mergedBy: "ivy-agent", state: "merged" } as never, REVIEW, 2,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, {});
  expect(receipt).toContain("- Defaults taken (1), listed on the PR:\n  - a grey badge, because it matches the card");
  const none = closeResolution(ctx, { ...pr(), headSha: "c".repeat(40), mergedBy: "ivy-agent", state: "merged" } as never, REVIEW, 2,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, {});
  expect(none).not.toContain("Defaults taken");
 });

 const settled = (round = 2, file = "src/system-sweep-view.ts", line = 17, title = "Beacon readings inherit the shipment lead's lifecycle") => ({
  ...REVIEW, round, settled: 1, nits: 0,
  body: `### CodeQuality\n\n- **[important]** \`${file}:${line}\` — **${title}**\n  A real defect found outside the delta.\n\n- **[nit]** \`other.ts:1\` — **A nit**\n  Do not file this.`,
 });

 test.each([
  ["partly settled round", { majors: 2 }, "- **[important]** `gating.ts:2` — **Fixed in a later round**\n  This gated the change."],
  ["round with a blocker", { blockers: 1 }, "- **[blocker]** `gating.ts:2` — **Fixed blocker**\n  This gated the change."],
  ["body with an uncounted blocker", {}, "- **[blocker]** `gating.ts:2` — **Fixed blocker**\n  This gated the change."],
  ["body with an uncounted major", {}, "- **[important]** `gating.ts:2` — **Extra major**\n  Ambiguous counts."],
  ["unreadable findings", { body: "No readable findings" }, ""],
 ] as const)("a %s reports ambiguity without filing gating findings as settled", async (_name, fields, extra) => {
  const round = { ...settled(), ...fields };
  round.body += `\n\n${extra}`;
  const edits: string[] = [];
  ctx.journal.updateWorker("1", ctx.map.repo, { mergeMessageId: "merge-card" });
  ctx.editMergeCard = async (_id, content) => { edits.push(content); };
  const clean = { ...REVIEW, round: 3, blockers: 0, majors: 0, nits: 0 };
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, clean, [round, clean]);
  expect(fake.calls).toEqual([]);
  expect(filings.settled).toEqual([{ title: "round 2", outcome: { error: expect.stringContaining("cannot identify settled findings") } }]);
  expect(events()).toContainEqual(expect.stringContaining("filing FAILED: cannot identify settled findings"));
  expect(edits[0]).toContain("cannot identify settled findings");
  const receipt = closeResolution(ctx, { ...pr(), headSha: REVIEW.sha, state: "merged" } as never, clean, 3,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, filings);
  expect(receipt).toContain("filing failed (cannot identify settled findings");
 });

 test("a settled major on a merged PR files one propose node and names it on the merge card", async () => {
  const edits: string[] = [];
  ctx.journal.updateWorker("1", ctx.map.repo, { mergeMessageId: "merge-card" });
  ctx.editMergeCard = async (id, content) => { expect(id).toBe("merge-card"); edits.push(content); };
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, settled());
  expect(filings).toEqual({ settled: [{ title: "Beacon readings inherit the shipment lead's lifecycle", outcome: { node: "300" } }] });
  expect(fake.nodes.get("300")).toMatchObject({ parent: "1", autonomy: "propose" });
  const body = fake.nodes.get("300")!.body!;
  expect(body).toContain("src/system-sweep-view.ts:17");
  expect(body).toContain("Beacon readings inherit the shipment lead's lifecycle");
  expect(body).toContain("A real defect found outside the delta.");
  expect(body).toContain(pr().webUrl);
  expect(body).not.toContain("Do not file this");
  expect(edits[0]).toContain("follow-up node #300 (propose)");
  const receipt = closeResolution(ctx, { ...pr(), headSha: REVIEW.sha, state: "merged" } as never, settled(), 2,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, filings);
  expect(receipt).toContain("filed as node #300");
 });

 test("restatements across rounds and resumed closes file once by title and file, ignoring line and text", async () => {
  const rounds = [settled(), { ...settled(3, undefined, 90), body: settled(3, undefined, 90).body.replace("A real defect", "Restated defect") }];
  const clean = { ...REVIEW, round: 4, majors: 0, nits: 0 };
  const merged = { ...pr(), mergeCommitSha: null };
  const filings = await scribeAfterMerge(ctx, merged, clean, rounds);
  expect(filings.settled).toHaveLength(1);
  expect(await scribeAfterMerge(ctx, merged, clean, rounds)).toEqual(filings);
  expect(fake.calls.filter(c => c.startsWith("add"))).toHaveLength(1);
 });

 test("different titles or files remain separate settled findings", async () => {
  const rounds = [settled(), settled(3, "other.ts"), settled(4, undefined, 17, "Another defect")];
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, rounds[2], rounds);
  expect(filings.settled).toHaveLength(3);
  expect(fake.calls.filter(c => c.startsWith("add"))).toHaveLength(3);
 });

 test("a settled filing failure is journalled and returned without stopping the post-merge pass", async () => {
  fake.state.addFails = new GraphWriteError("filing unavailable");
  const filings = await scribeAfterMerge(ctx, pr(), settled());
  expect(filings.settled?.[0].outcome).toEqual({ error: "filing unavailable" });
  expect(filings.landmines).toMatchObject({ count: 1 });
  expect(events()).toContainEqual(expect.stringContaining("FAILED: filing unavailable"));
 });

 test("a merge card edit failure is journalled without discarding the filed node", async () => {
  ctx.journal.updateWorker("1", ctx.map.repo, { mergeMessageId: "merge-card" });
  ctx.editMergeCard = async () => { throw new Error("Discord unavailable"); };
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, settled());
  expect(filings.settled?.[0].outcome).toEqual({ node: "300" });
  expect(ctx.journal.listEvents(ctx.map.repo, 50).some(e => e.detail?.includes("merge card FAILED: Error: Discord unavailable"))).toBe(true);
 });

 test("a clean review and a merge with no marker comments file nothing", async () => {
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, { ...REVIEW, majors: 0, nits: 0 });
  expect(filings).toEqual({});
  expect(fake.calls).toEqual([]);
 });

 const impact = (behavior: number, checks: number, prose: number) =>
  `Round impact: behavior ${behavior}, checks ${checks}, prose ${prose}; unclassified impact 0; prior-round surface 0; restated from earlier rounds 0.`;

 test("a prose-only round files nothing: the nits stay on the PR, journalled and named in the receipt", async () => {
  const nitsOnly = { ...REVIEW, majors: 0, nits: 9, body: `### CodeQuality\n\n${impact(0, 0, 9)}` };
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, nitsOnly);
  expect(filings).toEqual({ review: { leftOnChange: 9 } });
  expect(fake.calls).toEqual([]);
  expect(events()).toEqual([
   "left the last review's 9 nit(s) on PR #42 (https://github.com/acme/widgets/pull/42), not filed (no blocker or major)",
  ]);
  const receipt = closeResolution(ctx, { ...pr(), headSha: "c".repeat(40), mergedBy: "ivy-agent", state: "merged" } as never, nitsOnly, 2,
   { state: "green", runId: 1, runUrl: "u", runName: "build", snapshot: "" }, undefined, filings);
  expect(receipt).toContain("- Unfixed review findings: 0 blocker(s), 0 major(s) and 9 nit(s) from the last sage round stay on the PR (https://github.com/acme/widgets/pull/42); findings below a major are not filed back.");
 });

 test("a nit-severity finding stays on the PR even when it asks a behavior or check change, or the round has no impact line", async () => {
  for (const body of [impact(1, 0, 4), impact(0, 1, 4), `${impact(0, 0, 2)}\n\n${impact(1, 0, 2)}`, "### CodeQuality\nno impact line"]) {
   const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, { ...REVIEW, majors: 0, nits: 5, body });
   expect(filings.review).toEqual({ leftOnChange: 5 });
  }
  expect(fake.calls).toEqual([]);
 });

 test("a round that left a blocker files it below the node", async () => {
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, { ...REVIEW, blockers: 1, majors: 0, nits: 0 });
  expect(filings).toEqual({ review: { node: "300" } });
 });

 test("a round that left a major files it below the node", async () => {
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: null }, { ...REVIEW, nits: 0 });
  expect(filings).toEqual({ review: { node: "300" } });
  expect(fake.nodes.get("300")).toMatchObject({ parent: "1", autonomy: "propose" });
 });

 test("a failed add is journalled and named, and the pass goes on", async () => {
  fake.state.addFails = new GraphWriteError("soma graph add below 1 failed (exit 1): boom");
  const filings = await scribeAfterMerge(ctx, pr(), REVIEW);
  expect(filings.review).toEqual({ error: "soma graph add below 1 failed (exit 1): boom" });
  expect(filings.landmines).toMatchObject({ count: 1, error: expect.stringContaining("boom") });
  expect(events().some((d) => d.startsWith("filing the last review's findings (split-out-of-review) FAILED"))).toBe(true);
 });

 test("an unreadable merge commit is named, not filed", async () => {
  const filings = await scribeAfterMerge(ctx, { ...pr(), mergeCommitSha: "f".repeat(40) }, undefined);
  expect(filings.landmines).toMatchObject({ unread: expect.stringContaining("git diff ffffffff^1 exited") });
  expect(fake.calls).toEqual([]);
 });

 test("a superseded supervisor files nothing", async () => {
  ctx.journal.beginGeneration(ctx.node.ref.id, ctx.map.repo);
  await expect(scribeAfterMerge(ctx, pr(), REVIEW)).rejects.toThrow(FencedError);
  expect(fake.calls).toEqual([]);
 });

 const VSA = ["- [ ] ISC-2: Claims cite a criterion.", "- [x] ISC-3.1: A sub-criterion.", "- [ ] ISC-7: Another."].join("\n");
 const pushVsa = () => commitVsaToOrigin(ctx.canonical, VSA);
 const lastLine = (id: string) => fake.nodes.get(id)?.body?.trimEnd().split("\n").at(-1);
 const prerequisite = (resume: string, ruling = false) => (fake.nodes.set(ctx.node.ref.id, { parent: "5", blockedBy: [], autonomy: "auto" }), fileBlockedPrerequisite(fake.graph, ctx.journal, {
  map: ctx.map, node: { id: ctx.node.ref.id, title: "t", parent: { id: "5" } },
  report: { reason: "blocked", resume, ...(ruling ? { ruling: true } : {}) },
  isc: () => scribeIscLine(ctx),
 }));

 test("a split-out node copies the spawning node's VSA criteria as Serves and drops unknown IDs", async () => {
  await pushVsa();
  ctx.node = { ...ctx.node, body: "Serves ISC-7, ISC-99 and ISC-3.1." };
  await scribeAfterMerge(ctx, pr(), REVIEW);
  expect(lastLine("300")).toBe("Serves: ISC-7, ISC-3.1.");
  expect(lastLine("301")).toBe("Serves: ISC-7, ISC-3.1.");
 });

 test("a scribe prerequisite copies the parked node's valid citations and drops unknown IDs", async () => {
  await pushVsa();
  ctx.node = { ...ctx.node, body: "Serves: ISC-2, ISC-42." };
  expect(await prerequisite("publish the SDK")).toMatchObject({ kind: "filed", node: "300" });
  expect(lastLine("300")).toBe("Serves: ISC-2.");
 });

 test("a scribe prerequisite of a node citing no criterion writes the none-line naming it", async () => {
  await pushVsa();
  ctx.node = { ...ctx.node, body: "Cites ISC-42 only, which VSA.md does not have." };
  await prerequisite("publish the SDK");
  expect(lastLine("300")).toBe(`ISC: none (follows #${ctx.node.ref.id}, which cites no ISC)`);
 });

 test("a ruling prerequisite (a decision node) carries no ISC line", async () => {
  await pushVsa();
  await prerequisite("the principal rules on the budget", true);
  expect(fake.nodes.get("300")?.body).not.toContain("ISC");
 });

 test("a base without VSA.md files without an ISC line", async () => {
  ctx.node = { ...ctx.node, body: "Serves ISC-2." };
  await scribeAfterMerge(ctx, pr(), REVIEW);
  expect(fake.nodes.get("300")?.body).not.toMatch(/^(Serves:|ISC: none)/m);
 });

 test("an unreadable VSA.md files without a line and journals why", async () => {
  ctx.map.base = "no-such-branch";
  await scribeAfterMerge(ctx, pr(), REVIEW);
  expect(fake.nodes.get("300")?.body).not.toMatch(/^(Serves:|ISC: none)/m);
  expect(events().filter((d) => d.startsWith("reading VSA.md on origin/no-such-branch for the ISC line FAILED"))).toHaveLength(1);
 });

 test("templates name their provenance and quote untrusted text in a fence it cannot close", () => {
  const spec = splitOutOfReviewSpec("acme/widgets", { id: "1", title: "t" }, { number: 42, url: "u" }, { ...REVIEW, body: "````\n@someone fixes #3" });
  expect(spec.body).toContain("Split out of node #1 (PR #42), raised in review and deliberately not done.");
  expect(spec.body).toContain("`````\n````\n@someone fixes #3\n`````");
  const comments = codeCommentSpec("acme/widgets", { id: "1", title: "t" }, { number: 42, url: "u" }, mergeSha,
   Array.from({ length: 60 }, (_, i) => ({ path: "a.ts", line: i + 1, text: "// TODO" })));
  expect(comments.body).toContain("added 60 marker comment(s)");
  expect(comments.body).toContain("… and 10 more");
  for (const s of [spec, comments]) expect(s).toMatchObject({ autonomy: "propose", kind: "build", labels: ["orienteer:build"] });
 });
});
