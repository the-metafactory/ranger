import { createContext, Script } from "node:vm";
import { createHandler } from "../src/serve.ts";

export interface PageElement {
 text: string;
 title: string;
 href: string;
 disabled: boolean;
}

export interface PageAction {
 method: string;
 path: string;
 token: string | null;
 body: unknown;
}

export interface DashboardPage {
 readonly actions: readonly PageAction[];
 readonly confirms: readonly string[];
 text(id: string): string;
 all(tag: string, id?: string): PageElement[];
 click(label: string, id?: string): Promise<void>;
 advance(ms: number): Promise<void>;
}

export interface PageOptions {
 url: string;
 fetch: (request: Request) => Response | Promise<Response>;
 confirm?: (message: string) => boolean;
}

interface PageRequest {
 method?: string;
 headers?: Record<string, string>;
 body?: string;
}

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

class FakeElement {
 [property: string]: unknown;
 childNodes: (FakeElement | string)[] = [];
 onclick: (() => unknown) | null = null;

 constructor(readonly tagName: string) {}

 append(...nodes: unknown[]): void {
  this.childNodes.push(...nodes.map((node) => (node instanceof FakeElement ? node : String(node))));
 }

 replaceChildren(...nodes: unknown[]): void {
  this.childNodes = [];
  this.append(...nodes);
 }

 get textContent(): string {
  return this.childNodes.map((node) => (typeof node === "string" ? node : node.textContent)).join("");
 }

 set textContent(text: unknown) {
  this.replaceChildren(...(text === null || text === "" ? [] : [text]));
 }

 descendants(): FakeElement[] {
  return this.childNodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...node.descendants()]));
 }
}

function stringProperty(element: FakeElement, name: string): string {
 const value = element[name];
 return typeof value === "string" ? value : "";
}

function parseHtml(html: string): FakeElement {
 const root = new FakeElement("#document");
 const open = [root];
 new HTMLRewriter()
  .on("*", {
   element(found) {
    const element = new FakeElement(found.tagName);
    for (const [name, value] of found.attributes) element[name === "class" ? "className" : name] = value;
    open.at(-1)!.append(element);
    if (VOID_TAGS.has(found.tagName)) return;
    open.push(element);
    found.onEndTag(() => { open.pop(); });
   },
  })
  .onDocument({ text(chunk) { if (chunk.text !== "") open.at(-1)!.append(chunk.text); } })
  .transform(html);
 return root;
}

class FakeTimers {
 private now = 0;
 private nextId = 1;
 private readonly pending = new Map<number, { at: number; every: number | null; run: () => unknown }>();

 add(run: () => unknown, ms: number, repeats: boolean): number {
  this.pending.set(this.nextId, { at: this.now + ms, every: repeats ? ms : null, run });
  return this.nextId++;
 }

 clear(id: number): void {
  this.pending.delete(id);
 }

 async advance(ms: number, settle: () => Promise<void>): Promise<void> {
  const until = this.now + ms;
  for (;;) {
   const [due] = [...this.pending].filter(([, timer]) => timer.at <= until).sort(([, a], [, b]) => a.at - b.at);
   if (due === undefined) break;
   const [id, timer] = due;
   this.now = timer.at;
   if (timer.every === null) this.pending.delete(id);
   else timer.at += timer.every;
   await timer.run();
   await settle();
  }
  this.now = until;
 }
}

type GetState = Parameters<typeof createHandler>[0]["getState"];

export const viewOnlyHandler = (getState: GetState, token = "t".repeat(48)) => createHandler({
 port: 7311, token, getState, refresh: () => {}, launch: () => {}, verifyGrilling: async () => null,
});

export const viewDashboardPage = (getState: GetState): Promise<DashboardPage> =>
 openDashboardPage({ url: "http://127.0.0.1:7311/", fetch: viewOnlyHandler(getState) });

export async function openDashboardPage(options: PageOptions): Promise<DashboardPage> {
 const { origin, host } = new URL(options.url);
 const served = await options.fetch(new Request(options.url, { headers: { host } }));
 if (!served.ok) throw new Error(`the dashboard page answered ${served.status}: ${await served.text()}`);
 const root = parseHtml(await served.text());
 const scripts = root.descendants().filter((element) => element.tagName === "script");
 if (scripts.length !== 1) throw new Error(`the dashboard page has ${scripts.length} scripts, expected 1`);

 const actions: PageAction[] = [];
 const confirms: string[] = [];
 const timers = new FakeTimers();
 const stored = new Map<string, string>();
 let inFlight = 0;

 const settle = async (): Promise<void> => {
  do await new Promise((resolve) => setImmediate(resolve));
  while (inFlight > 0);
 };
 const byId = (id: string): FakeElement | null => root.descendants().find((element) => element.id === id) ?? null;
 const within = (id: string | undefined): FakeElement => {
  if (id === undefined) return root;
  const element = byId(id);
  if (element === null) throw new Error(`the page has no element #${id}`);
  return element;
 };
 const pageFetch = async (path: string, init: PageRequest = {}) => {
  inFlight += 1;
  try {
   const request = new Request(new URL(path, options.url).href, { ...init, headers: { ...init.headers, host, origin } });
   if (request.method !== "GET") {
    actions.push({
     method: request.method,
     path: new URL(request.url).pathname,
     token: request.headers.get("x-ranger-token"),
     body: JSON.parse(init.body ?? "null"),
    });
   }
   const response = await options.fetch(request);
   const body = await response.text();
   return { ok: response.ok, status: response.status, statusText: response.statusText, json: async () => JSON.parse(body) as unknown };
  } finally {
   inFlight -= 1;
  }
 };

 const document = {
  createElement: (tag: string) => new FakeElement(tag),
  createTextNode: (text: string) => text,
  getElementById: byId,
  querySelector: (selector: string) => {
   const match = /^(\w+)\[([\w-]+)="([^"]*)"\]$/.exec(selector);
   if (match === null) throw new Error(`the fake document cannot select ${selector}`);
   const [, tag, attribute, value] = match;
   return root.descendants().find((element) => element.tagName === tag && element[attribute] === value) ?? null;
  },
 };
 new Script(scripts[0].textContent, { filename: "dashboard-page-script.js" }).runInContext(createContext({
  document,
  fetch: pageFetch,
  confirm: (message: string) => {
   confirms.push(message);
   if (options.confirm === undefined) throw new Error(`the page asked for an unexpected confirm: ${message}`);
   return options.confirm(message);
  },
  localStorage: {
   getItem: (key: string) => stored.get(key) ?? null,
   setItem: (key: string, value: string) => { stored.set(key, value); },
  },
  setTimeout: (run: () => unknown, ms: number) => timers.add(run, ms, false),
  setInterval: (run: () => unknown, ms: number) => timers.add(run, ms, true),
  clearTimeout: (id: number) => { timers.clear(id); },
  clearInterval: (id: number) => { timers.clear(id); },
 }));
 await settle();

 return {
  actions,
  confirms,
  text: (id) => within(id).textContent,
  all: (tag, id) => within(id).descendants().filter((element) => element.tagName === tag).map((element) => ({
   text: element.textContent,
   title: stringProperty(element, "title"),
   href: stringProperty(element, "href"),
   disabled: Boolean(element.disabled),
  })),
  async click(label, id) {
   const buttons = within(id).descendants().filter((element) => element.tagName === "button");
   const matches = buttons.filter((button) => button.textContent === label);
   if (matches.length !== 1) {
    throw new Error(`${matches.length} buttons read "${label}", expected 1; the buttons are: ${buttons.map((button) => button.textContent).join(", ")}`);
   }
   if (matches[0].disabled) throw new Error(`the button "${label}" is disabled: ${stringProperty(matches[0], "title")}`);
   await matches[0].onclick?.();
   await settle();
  },
  advance: (ms) => timers.advance(ms, settle),
 };
}
