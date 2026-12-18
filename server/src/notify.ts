/**
 * Optional failure alerts: a plain-text POST to NOTIFY_URL (ntfy, a webhook relay, ...).
 * Sending never throws; an unreachable alert endpoint must not break a sync.
 * The URL is treated as a secret (it may carry a token, e.g. ntfy ?auth=): it is never
 * logged, and failures report only the HTTP status or the error type.
 */
export type Notify = (message: string) => Promise<void>;

export function makeNotifier(url: string, log: (msg: string) => void = () => {}): Notify {
  if (!url) return async () => {};
  return async (message) => {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "text/plain; charset=utf-8", title: "Backlog Roulette" },
        body: message,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) log(`Alert POST failed with HTTP ${res.status}`);
    } catch (err) {
      log(`Alert POST failed: ${(err as Error).name}`);
    }
  };
}
