import { useCallback, useEffect, useState } from "react";

interface Health {
  ok: boolean;
  version: string;
  steamConfigured: boolean;
  importEnabled: boolean;
  authMode: string;
}

interface CollectionSummary {
  id: string;
  name: string;
  kind: string;
  count: number | null;
  note?: string;
  importedAt: number;
}

interface JobState {
  name: string;
  lastStartedAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  failingSince: number | null;
}

interface SyncStatus {
  running: boolean;
  jobs: JobState[];
  library: {
    owned: number;
    storeItems: { done: number; total: number };
    storeDetails: { done: number; total: number };
    tags: number;
  };
}

const JOB_LABELS: Record<string, string> = {
  owned: "Owned games",
  tags: "Tag names",
  "store-items": "Store data",
  "store-details": "Store pages",
  backup: "Backup",
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

function ago(seconds: number | null): string {
  if (!seconds) return "never";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (s < 90) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function Progress({ label, done, total }: { label: string; done: number; total: number }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <li>
      <span>{label}</span>
      <span className="muted">
        {done.toLocaleString()} / {total.toLocaleString()} ({pct}%)
      </span>
    </li>
  );
}

/** Status shell until the library UI lands (M2). */
export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [collections, setCollections] = useState<CollectionSummary[] | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getJson<SyncStatus>("/api/sync/status").then(setStatus, () => setStatus(null));
    getJson<{ collections: CollectionSummary[] }>("/api/collections").then(
      (r) => setCollections(r.collections),
      () => setCollections([]),
    );
  }, []);

  useEffect(() => {
    getJson<Health>("/api/health").then(setHealth, (e: Error) => setError(e.message));
    refresh();
    const timer = setInterval(refresh, 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const syncNow = async () => {
    const res = await fetch("/api/sync", { method: "POST" });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    setSyncMessage(res.status === 202 ? "Sync started." : res.status === 409 ? "A sync is already running." : (body.error ?? `HTTP ${res.status}`));
    refresh();
  };

  return (
    <main className="shell">
      <header>
        <h1>Backlog Roulette</h1>
        <p className="tagline">Spin your Steam backlog. Play the thing.</p>
      </header>

      <section className="card">
        <h2>Server</h2>
        {error && <p className="bad">Can't reach the server: {error}</p>}
        {health && (
          <ul className="status">
            <li className={health.steamConfigured ? "good" : "bad"}>
              Steam API {health.steamConfigured ? "configured" : "not configured (set STEAM_API_KEY and STEAM_ID)"}
            </li>
            <li className={health.importEnabled ? "good" : "bad"}>
              Collections import {health.importEnabled ? "enabled" : "disabled (set SYNC_TOKEN)"}
            </li>
            <li>Auth: {health.authMode}</li>
            <li>Version {health.version}</li>
          </ul>
        )}
      </section>

      {status && (
        <section className="card">
          <h2>Library {status.running && <span className="muted">· syncing…</span>}</h2>
          <ul className="collections">
            <li>
              <span>Owned games</span>
              <span className="muted">{status.library.owned.toLocaleString()}</span>
            </li>
            <Progress label="Store data" {...status.library.storeItems} />
            <Progress label="Store pages" {...status.library.storeDetails} />
          </ul>
          {status.jobs.length > 0 && (
            <ul className="collections jobs">
              {status.jobs.map((j) => (
                <li key={j.name} className={j.lastError ? "bad" : undefined}>
                  <span>{JOB_LABELS[j.name] ?? j.name}</span>
                  <span className="muted">{j.lastError ? `failing: ${j.lastError}` : `ok ${ago(j.lastOkAt)}`}</span>
                </li>
              ))}
            </ul>
          )}
          <button className="secondary" onClick={syncNow} disabled={status.running || !health?.steamConfigured}>
            Sync now
          </button>
          {syncMessage && <p className="muted">{syncMessage}</p>}
        </section>
      )}

      <section className="card">
        <h2>Collections</h2>
        {collections === null && <p>Loading…</p>}
        {collections?.length === 0 && <p>None imported yet. Run the sync script on the PC where Steam is installed.</p>}
        {collections && collections.length > 0 && (
          <ul className="collections">
            {collections.map((c) => (
              <li key={c.id} title={c.note}>
                <span>
                  {c.name}
                  {c.kind === "dynamic" && <span className="muted"> · dynamic</span>}
                </span>
                <span className="muted">{c.count ?? "?"}{c.note ? " *" : ""}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <button className="spin" disabled title="Coming in M3">
        Spin
      </button>
    </main>
  );
}
