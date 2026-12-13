import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileWorkerSocket, socketTestRoot, socketTestUid, withWorkerSocket } from "./worker-socket-fixture.ts";

const root = socketTestRoot();
const receiver = join(root, "receiver");
const config = join(root, "operator's config");
const binary = join(root, "production");
const marker = config + ".started";
const uid = String(socketTestUid);
const wrong = String(socketTestUid + 1);
const payload = Buffer.from([0x61,0x00,0x62,0xff,0x0a]);

beforeAll(() => {
 writeFileSync(config, "fixture", { mode: 0o600 });
 writeFileSync(receiver, `#!/bin/sh
set -eu
test "$#" = 3 && test "$1" = --local-stdio && test "$2" = --config || exit 2
test -z "\${SSH_ORIGINAL_COMMAND-}" && test -z "\${UNWANTED-}" || exit 3
printf started > "$3.started"
cat > "$3.input"
cat "$3.input"
`, { mode: 0o500 });
 compileWorkerSocket(binary);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function invoke(program: string, ...args: string[]) {
 return Bun.spawnSync([program, ...args], { stdin: payload, timeout: 2000 });
}

test("the production socket refuses root, same-account and malformed peer identities", () => {
 for (const id of ["0",uid,"-1","+5"," 5","5 ","010","4294967295","4294967296",""]) {
  const socket = join(root, "invalid");
  expect(invoke(binary,"listen",socket,id,receiver,config).exitCode).toBe(1);
  expect(existsSync(socket)).toBe(false);
 }
});

test("unsafe and existing paths are never bound or replaced", () => {
 const unsafe = join(root, "unsafe");
 mkdirSync(unsafe);
 chmodSync(unsafe, 0o777);
 const link = join(root, "link");
 symlinkSync(root,link);
 for (const path of [join(unsafe,"s"), join(link,"s"), root+"/./s", config, root+"/"+"a".repeat(110)]) {
  expect(invoke(binary,"listen",path,wrong,receiver,config).exitCode).toBe(1);
 }
 expect(readFileSync(config,"utf8")).toBe("fixture");
 expect(existsSync(join(root,"s"))).toBe(false);
});

test("a misidentified client is refused before launching the pinned receiver", async () => {
 const other = join(root,"unauthorized");
 writeFileSync(other,"fixture",{mode:0o600});
 await withWorkerSocket(receiver,other,async ({binary: client,socket}) => {
  expect(invoke(client,"connect",socket,uid).exitCode).toBe(1);
  expect(existsSync(other+".started")).toBe(false);
 }, Number(wrong));
});

test("the connector authenticates the listener and the receiver gets fixed arguments and only payload bytes", async () => {
 await withWorkerSocket(receiver,config,async ({binary: client,socket}) => {
  expect(invoke(binary,"connect",socket,uid).exitCode).toBe(1);
  expect(invoke(client,"connect",socket,wrong).exitCode).toBe(1);
  expect(invoke(client,"listen",socket,uid,receiver,config).exitCode).toBe(1);
  const reply = invoke(client,"connect",socket,uid);
  expect(reply.exitCode).toBe(0);
  expect(reply.stdout).toEqual(payload);
  expect(readFileSync(marker,"utf8")).toBe("started");
  expect(readFileSync(config+".input")).toEqual(payload);
 });
});

test("the listener rechecks pinned files before every dispatch", async () => {
 const path = join(root,"mutable-config");
 writeFileSync(path,"fixture",{mode:0o600});
 await withWorkerSocket(receiver,path,async ({binary: client,socket}) => {
  chmodSync(path,0o644);
  expect(invoke(client,"connect",socket,uid).exitCode).toBe(1);
  expect(existsSync(path+".started")).toBe(false);
  chmodSync(path,0o600);
  expect(invoke(client,"connect",socket,uid).stdout).toEqual(payload);
 });
});

test("disconnect and listener shutdown drain an admitted receiver", async () => {
 const slow = join(root,"slow");
 writeFileSync(slow,`#!/bin/sh
set -eu
cat > "$3.accepted"
i=0
while test ! -f "$3.release"; do
 i=$((i+1))
 test "$i" -lt 100
 sleep 0.05
done
sleep 0.1
printf complete > "$3.finished"
`,{mode:0o500});
 await withWorkerSocket(slow,config,async ({binary: client,socket}) => {
  const child = Bun.spawn([client,"connect",socket,uid],{stdin:payload,stdout:"pipe",stderr:"pipe"});
  try {
   const until = Date.now()+3000;
   while (!existsSync(config+".accepted") && Date.now()<until) await Bun.sleep(10);
   expect(existsSync(config+".accepted")).toBe(true);
  } finally {
   child.kill("SIGKILL");
   await child.exited;
   writeFileSync(config+".release","continue");
  }
 });
 expect(readFileSync(config+".accepted")).toEqual(payload);
 expect(readFileSync(config+".finished","utf8")).toBe("complete");
});

test("a listener with the wrong kernel UID receives no bytes even in a trusted directory", async () => {
 const prefix = join(root,"directory-owner.h");
 const client = join(root,"trusted-dir");
 const path = join(root,"peer-check");
 writeFileSync(path,"fixture",{mode:0o600});
 writeFileSync(prefix,`#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <sys/stat.h>
#include <unistd.h>
static int directory_stat(const char *path, struct stat *info) {
    int result = lstat(path, info);
    if (!result && S_ISDIR(info->st_mode) && info->st_uid == geteuid()) info->st_uid++;
    return result;
}
#define lstat directory_stat
`);
 compileWorkerSocket(client,false,prefix);
 await withWorkerSocket(receiver,path,async ({socket}) => {
  const reply = invoke(client,"connect",socket,wrong);
  expect(reply.exitCode).toBe(1);
  expect(reply.stdout.length).toBe(0);
 });
 expect(readFileSync(path+".input").length).toBe(0);
});

test("the first connection after four completed receivers is admitted immediately", async () => {
 const hold = join(root,"hold");
 const path = join(root,"concurrency");
 writeFileSync(path,"fixture",{mode:0o600});
 writeFileSync(hold,`#!/bin/sh
set -eu
cat >/dev/null
printf ready > "$3.$$"
i=0
while test ! -f "$3.open"; do
 i=$((i+1))
 test "$i" -lt 100
 sleep 0.05
done
printf done
`,{mode:0o500});
 await withWorkerSocket(hold,path,async ({binary: client,socket}) => {
  const children = Array.from({length:4},() => Bun.spawn([client,"connect",socket,uid],{
   stdin:payload, stdout:"pipe", stderr:"pipe",
  }));
  try {
   const until = Date.now()+3000;
   const ready = () => readdirSync(root).filter(name => name.startsWith("concurrency.")).length;
   while (ready() < 4 && Date.now()<until) await Bun.sleep(10);
   expect(ready()).toBe(4);
   expect(invoke(client,"connect",socket,uid).exitCode).toBe(1);
  } finally {
   writeFileSync(path+".open","release");
  }
  expect(await Promise.all(children.map(child => child.exited))).toEqual([0,0,0,0]);
  expect(invoke(client,"connect",socket,uid).stdout.toString()).toBe("done");
 });
});
