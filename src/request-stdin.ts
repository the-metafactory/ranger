export async function readRequest(reviver?: (key: string, value: unknown) => unknown): Promise<unknown> {
 let raw = "";
 const timer = setTimeout(() => process.stdin.destroy(new Error("request input timed out after 5000ms")), 5_000);
 try {
  for await (const chunk of process.stdin) {
   raw += String(chunk);
   if (Buffer.byteLength(raw) > 16_384) throw new Error("request exceeds 16384 bytes");
  }
  return JSON.parse(raw, reviver) as unknown;
 } finally {
  clearTimeout(timer);
 }
}
