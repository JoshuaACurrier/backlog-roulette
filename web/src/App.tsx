import { useEffect, useState } from "react";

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
  count: number;
  importedAt: number;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

/** Placeholder shell: shows server status and imported collections until the library UI lands (M2). */
export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [collections, setCollections] = useState<CollectionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<Health>("/api/health").then(setHealth, (e: Error) => setError(e.message));
    getJson<{ collections: CollectionSummary[] }>("/api/collections").then(
      (r) => setCollections(r.collections),
      () => setCollections([]),
    );
  }, []);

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

      <section className="card">
        <h2>Collections</h2>
        {collections === null && <p>Loading…</p>}
        {collections?.length === 0 && <p>None imported yet. Run the sync script on the PC where Steam is installed.</p>}
        {collections && collections.length > 0 && (
          <ul className="collections">
            {collections.map((c) => (
              <li key={c.id}>
                <span>{c.name}</span>
                <span className="muted">{c.kind === "dynamic" ? "dynamic" : c.count}</span>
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
