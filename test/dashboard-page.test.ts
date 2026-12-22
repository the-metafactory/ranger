import { describe, expect, test } from "bun:test";
import { openDashboardPage } from "./dashboard-page.ts";

const url = "http://127.0.0.1:7311/";
const serving = (script: string, state: () => Response = () => Response.json({})) => {
 const reads: string[] = [];
 const fetch = (request: Request): Response => {
  const { pathname } = new URL(request.url);
  if (pathname === "/") return new Response(`<body><p id="out">as served</p><button id="go">Go</button><script>${script}</script></body>`);
  reads.push(pathname);
  return state();
 };
 return { url, fetch, reads };
};

describe("node #709 — the helper that runs the dashboard page", () => {
 test("a script that does not parse fails the load with its syntax error", async () => {
  await expect(openDashboardPage(serving("const broken = ;"))).rejects.toThrow(/Unexpected token ';'/);
 });

 test("a script that throws while loading fails the load with that error", async () => {
  await expect(openDashboardPage(serving('throw new Error("boom at load");'))).rejects.toThrow("boom at load");
 });

 test("a page that is refused or has no script fails the load", async () => {
  await expect(openDashboardPage({ url, fetch: () => new Response("host refused", { status: 403 }) })).rejects.toThrow("403: host refused");
  await expect(openDashboardPage({ url, fetch: () => new Response("<p></p>") })).rejects.toThrow("has 0 scripts");
 });

 test("time moves only when the test advances it", async () => {
  const options = serving('setInterval(() => fetch("/tick"), 10); setTimeout(() => fetch("/once"), 15);');
  const page = await openDashboardPage(options);
  expect(options.reads).toEqual([]);
  await page.advance(9);
  expect(options.reads).toEqual([]);
  await page.advance(21);
  expect(options.reads).toEqual(["/tick", "/once", "/tick", "/tick"]);
 });

 test("a click fails when its button is missing, disabled or its handler throws", async () => {
  const page = await openDashboardPage(serving('const b = document.getElementById("go"); b.onclick = async () => { b.disabled = true; b.title = "spent"; throw new Error("handler broke"); };'));
  await expect(page.click("Stop")).rejects.toThrow('0 buttons read "Stop", expected 1; the buttons are: Go');
  await expect(page.click("Go")).rejects.toThrow("handler broke");
  await expect(page.click("Go")).rejects.toThrow('"Go" is disabled: spent');
 });

 test("a confirm the test did not expect fails the click", async () => {
  const page = await openDashboardPage(serving('document.getElementById("go").onclick = () => { if (confirm("Sure?")) fetch("/gone", { method: "POST", body: "{}" }); };'));
  await expect(page.click("Go")).rejects.toThrow("unexpected confirm: Sure?");
  expect(page.actions).toEqual([]);
 });
});
