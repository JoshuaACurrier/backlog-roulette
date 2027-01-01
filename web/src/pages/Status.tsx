import { useCallback, useEffect, useState } from "react";
import { getJson, type CollectionSummary, type Health, type JobState, type SyncStatus } from "../api";
import { Link } from "../router";
import { apiPath, session } from "../session";

const JOB_LABELS: Record<string, string> = {
  owned: "Owned games",
  tags: "Tag names",
  "store-items": "Store data",
  igdb: "Time to beat and co-op (IGDB)",
  achievements: "Achievements",
  images: "Artwork cache",
  "private-games": "Private games check",
  "store-details": "Store pages",
  backup: "Backup",
};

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

function jobLabel(j: JobState, currentJob: string | null): string {
  if (j.name === currentJob) return "running…";
  if (j.lastError) return `failing: ${j.lastError}`;
  return j.lastOkAt ? `ok ${ago(j.lastOkAt)}` : "not finished yet";
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toLocaleString(undefined, { maximumFractionDigits: 0 })} MB`;
}

/** Server, sync and collection status. */
export function StatusPage() {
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
    const res = await fetch(apiPath("/api/sync"), { method: "POST" });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    setSyncMessage(res.status === 202 ? "Sync started." : res.status === 409 ? "A sync is already running." : (body.error ?? `HTTP ${res.status}`));
    refresh();
  };

  return (
    <div className="status-page">
      <section className="card">
        <h2>Server</h2>
        {health && !session().me.admin && <p className="muted">Running, version {health.version}</p>}
        {error && <p className="bad">Can't reach the server: {error}</p>}
        {health && session().me.admin && (
          <ul className="status">
            <li className={health.steamConfigured ? "good" : "bad"}>
              Steam API {health.steamConfigured ? "configured" : "not configured (set STEAM_API_KEY and STEAM_ID)"}
            </li>
            <li className={health.importEnabled ? "good" : "bad"}>
              Collections import {health.importEnabled ? "enabled" : "disabled (set SYNC_TOKEN)"}
            </li>
            <li>
              IGDB {health.igdbConfigured ? "configured" : "not configured (optional: set IGDB_CLIENT_ID and IGDB_CLIENT_SECRET for time to beat and co-op details)"}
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
            {health?.igdbConfigured && <Progress label="Looked up on IGDB" {...status.library.igdb} />}
            <li>
              <span>Artwork cache</span>
              <span className="muted">
                {status.images.images.toLocaleString()} images · {megabytes(status.images.bytes)} of {megabytes(status.images.maxBytes)}
              </span>
            </li>
            {status.snapshots && (
              <li>
                <span>Daily snapshot</span>
                <span className="muted">
                  {status.snapshots.days
                    ? `${status.snapshots.days.toLocaleString()} ${status.snapshots.days === 1 ? "day" : "days"} since ${status.snapshots.since}`
                    : "starts with the next sync"}
                </span>
              </li>
            )}
          </ul>
          {status.jobs.length > 0 && (
            <ul className="collections jobs">
              {status.jobs.map((j) => (
                <li key={j.name} className={j.lastError ? "bad" : undefined}>
                  <span>{JOB_LABELS[j.name] ?? j.name}</span>
                  <span className="muted">{jobLabel(j, status.currentJob)}</span>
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
        {collections?.length === 0 && <p>None yet. Add them on the <Link to="/settings">Settings page</Link>.</p>}
        {collections && collections.length > 0 && (
          <ul className="collections">
            {collections.map((c) => (
              <li key={c.id} title={c.note}>
                <span>
                  <Link to={`/library?col=${encodeURIComponent(c.id)}`}>{c.name}</Link>
                  {c.kind === "dynamic" && <span className="muted"> · dynamic</span>}
                </span>
                <span className="muted">{c.count ?? "?"}{c.note ? " *" : ""}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
