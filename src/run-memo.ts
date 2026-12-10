export class RunMemo {
 private readonly entries = new Map<string, Promise<unknown>>();

 once<T>(key: string, load: () => Promise<T>): Promise<T> {
  const held = this.entries.get(key);
  if (held !== undefined) return held as Promise<T>;
  const pending = load().catch((error: unknown) => {
   this.entries.delete(key);
   throw error;
  });
  this.entries.set(key, pending);
  return pending;
 }
}

export function once<T>(memo: RunMemo | undefined, key: string, load: () => Promise<T>): Promise<T> {
 return memo === undefined ? load() : memo.once(key, load);
}
