import { lstatSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { BRIDGE_READY_MARKER } from "./worker-egress.ts";

export const APPLE_GUEST_SOCKET = "/tmp/ranger-guest.sock";

export function appleBridgeProgram(port: number, guestSocket = APPLE_GUEST_SOCKET): string {
 if (!Number.isInteger(port) || port < 0 || port > 65535 || !isAbsolute(guestSocket)) throw Error("Invalid Apple bridge");
 return `import { createServer } from "node:net";
const peers = [], clients = [];
function accept(socket, waiting, opposite) {
 socket.on("error", () => socket.destroy());
 const peer = opposite.shift();
 if (peer) {
  peer.once("close", () => socket.destroy());
  socket.once("close", () => peer.destroy());
  socket.pipe(peer).pipe(socket);
  peer.resume();
  socket.resume();
  return;
 }
 if (waiting.length >= 8) return socket.destroy();
 waiting.push(socket);
 socket.once("close", () => {
  const index = waiting.indexOf(socket);
  if (index >= 0) waiting.splice(index, 1);
 });
}
const published = createServer({ pauseOnConnect: true }, s => accept(s, peers, clients));
const local = createServer({ pauseOnConnect: true }, s => accept(s, clients, peers));
published.listen(${JSON.stringify(guestSocket)}, () => {
 local.listen(${port}, "127.0.0.1", () => {
  console.log(${JSON.stringify(BRIDGE_READY_MARKER)} + " " + local.address().port);
 });
});`;
}

export function startAppleRelay(publication: string, proxy: string) {
 const parent = dirname(proxy);
 const owner = process.getuid?.();
 const dir = lstatSync(parent);
 const endpoint = lstatSync(proxy);
 if (!isAbsolute(proxy) || !isAbsolute(publication) || publication === proxy || dirname(publication) !== parent ||
     !dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o077) !== 0 || !endpoint.isSocket() || endpoint.uid !== owner ||
     lstatSync(publication, { throwIfNoEntry: false })) throw Error("Invalid Apple socket publication");
 const sockets = new Set<Socket>();
 let stopped = false;
 let failure: Error | undefined;
 const stop = (error: unknown) => {
  failure = new Error("Unsafe Apple socket publication", { cause: error });
  stopped = true;
  clearInterval(timer);
  for (const socket of sockets) socket.destroy();
 };
 const track = (socket: Socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => socket.destroy());
  return socket;
 };
 let published: { dev: number; ino: number } | undefined;
 function pair() {
  if (stopped) return;
  const entry = lstatSync(publication, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isSocket() || entry.uid !== owner) throw Error("Unexpected guest socket");
  if (published && (entry.dev !== published.dev || entry.ino !== published.ino)) throw Error("Guest socket changed");
  published = entry;
  const vacant = 8 - sockets.size;
  for (let i = 0; i < vacant; i++) openPeer();
 }
 function openPeer() {
  const guest = track(connect(publication));
  guest.once("data", (first: Buffer) => {
   if (stopped) return;
   try {
    const current = lstatSync(proxy);
    if (!current.isSocket() || current.dev !== endpoint.dev || current.ino !== endpoint.ino) throw Error("Proxy changed");
    const service = track(connect(proxy));
    service.once("close", () => guest.destroy());
    guest.once("close", () => service.destroy());
    service.write(first);
    guest.pipe(service).pipe(guest);
   } catch (error) { stop(error); }
  });
 }
 const timer = setInterval(() => {
  try { pair(); }
  catch (error) { stop(error); }
 }, 50);
 return {
  async close() {
   stopped = true;
   clearInterval(timer);
   await Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
    socket.once("close", () => { resolve(); });
    socket.destroy();
   })));
   if (failure) throw failure;
  },
 };
}
