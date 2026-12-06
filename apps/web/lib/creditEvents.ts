/**
 * The user's credit changed (a paid action was sent): a window event the app bar's `AccountMenu` and the drawers'
 * `useCreditLeft` listen to, so each reads `GET /api/me` again instead of showing the amount from page load. Client-safe.
 */
export const CREDIT_CHANGED_EVENT = "digestor:credit";

const browserWindow = (): EventTarget | undefined => (typeof window === "undefined" ? undefined : window);

/** Tell every credit display to read it again: call after a paid request was sent (whatever it answered). */
export function creditChanged(target: EventTarget | undefined = browserWindow()): void {
  target?.dispatchEvent(new Event(CREDIT_CHANGED_EVENT));
}

/** Calls `listener` on each `creditChanged()`; returns the unsubscribe. */
export function onCreditChanged(listener: () => void, target: EventTarget | undefined = browserWindow()): () => void {
  if (!target) return () => {};
  target.addEventListener(CREDIT_CHANGED_EVENT, listener);
  return () => target.removeEventListener(CREDIT_CHANGED_EVENT, listener);
}

/**
 * Reads now and again on every `creditChanged()`, handing each result to `apply`; a read that finishes after a newer one
 * started is dropped, failed reads are ignored, and nothing is applied after the returned stop (an effect's cleanup).
 */
export function watchCredit<T>(read: () => Promise<T>, apply: (value: T) => void, target: EventTarget | undefined = browserWindow()): () => void {
  let live = true;
  let latest = 0;
  const load = () => {
    const n = ++latest;
    read()
      .then((value) => {
        if (live && n === latest) apply(value);
      })
      .catch(() => {});
  };
  load();
  const off = onCreditChanged(load, target);
  return () => {
    live = false;
    off();
  };
}

/** `GET /api/me` without the HTTP cache; null when signed out or on any other refusal. */
export async function readMe<T>(): Promise<T | null> {
  const res = await fetch("/api/me", { cache: "no-store" });
  return res.ok ? ((await res.json()) as T) : null;
}
