/**
 * Wrong-attempt throttle per key (`ip:<ip>`, `email:<email>`, `register:<ip>`): 5 attempts in 10 minutes block the key until its oldest
 * attempt leaves the window. In memory with pruning: fine because the web app is a single process; a restart clears it.
 */
const MAX_WRONG = 5;
const WINDOW_MS = 10 * 60_000;

let clock: () => number = Date.now;
const wrong = new Map<string, number[]>();

function recent(key: string): number[] {
  const cutoff = clock() - WINDOW_MS;
  const kept = (wrong.get(key) ?? []).filter((t) => t > cutoff);
  if (kept.length > 0) wrong.set(key, kept);
  else wrong.delete(key);
  return kept;
}

/** First `x-forwarded-for` value, else "unknown". */
export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

export function isThrottled(key: string): boolean {
  return recent(key).length >= MAX_WRONG;
}

export function recordWrong(key: string): void {
  const kept = recent(key);
  kept.push(clock());
  wrong.set(key, kept);
  if (wrong.size > 1000) for (const key of [...wrong.keys()]) recent(key); // prune addresses whose window has passed
}

export function clearWrong(key: string): void {
  wrong.delete(key);
}

export function resetLoginThrottleForTests(now: () => number = Date.now): void {
  clock = now;
  wrong.clear();
}
