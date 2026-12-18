import { useEffect, useState, type ReactNode } from "react";
import { getJson, type CollectionSummary, type Health, type SyncStatus } from "./api";
import { Link } from "./router";

/**
 * Plain-language notes for a setup that isn't finished: no Steam key, a private profile,
 * the first sync still running, the store crawl part way, no collections imported yet.
 * Shows nothing once everything is in place.
 */

interface Setup {
  health: Health;
  status: SyncStatus | null;
  collections: CollectionSummary[];
}

let cached: { at: number; p: Promise<Setup> } | null = null;

function loadSetup(): Promise<Setup> {
  if (!cached || Date.now() - cached.at > 30_000) {
    const p = Promise.all([
      getJson<Health>("/api/health"),
      getJson<SyncStatus>("/api/sync/status").catch(() => null),
      getJson<{ collections: CollectionSummary[] }>("/api/collections").then(
        (r) => r.collections,
        () => [] as CollectionSummary[],
      ),
    ]).then(([health, status, collections]) => ({ health, status, collections }));
    p.catch(() => (cached = null));
    cached = { at: Date.now(), p };
  }
  return cached.p;
}

type Note = { kind: "bad" | "info"; text: ReactNode };

export function setupNotes(s: Setup, where: "library" | "spin"): Note[] {
  const notes: Note[] = [];
  if (!s.health.steamConfigured) {
    notes.push({ kind: "bad", text: "Steam isn't set up yet: set STEAM_API_KEY and STEAM_ID on the server, then restart it." });
    return notes;
  }
  const owned = s.status?.jobs.find((j) => j.name === "owned");
  if (owned?.lastError && /game details|no game list/i.test(owned.lastError)) {
    notes.push({
      kind: "bad",
      text: (
        <>
          Steam isn't sharing your games. In Steam, open your profile, then <b>Edit Profile → Privacy Settings</b>, set{" "}
          <b>Game details</b> to <b>Public</b>, and press Sync now on the <Link to="/status">Status page</Link>.
        </>
      ),
    });
  } else if (owned?.lastError) {
    notes.push({
      kind: "bad",
      text: (
        <>
          The last library sync failed ({owned.lastError}). Details on the <Link to="/status">Status page</Link>.
        </>
      ),
    });
  } else if (s.status && s.status.library.owned === 0) {
    notes.push({
      kind: "info",
      text: s.status.running ? (
        "The first sync is running: your games will appear in a minute or two."
      ) : (
        <>
          No games yet. Press Sync now on the <Link to="/status">Status page</Link>.
        </>
      ),
    });
  }
  const items = s.status?.library.storeItems;
  if (items && items.total > 0 && items.done < items.total) {
    notes.push({
      kind: "info",
      text: `Store data is still loading (${items.done.toLocaleString()} of ${items.total.toLocaleString()} games). Tags, filters and artwork fill in as it goes.`,
    });
  }
  if (where === "spin" && s.collections.length === 0) {
    notes.push({
      kind: "info",
      text: s.health.importEnabled
        ? "No Steam collections imported yet, so games you've filed as finished or hidden can still come up. Run the collections sync script on your Steam PC (see the README)."
        : "Steam collections can't be imported yet, so games you've filed as finished or hidden can still come up. Set SYNC_TOKEN on the server, then run the collections sync script on your Steam PC (see the README).",
    });
  }
  return notes;
}

export function SetupNotices({ where }: { where: "library" | "spin" }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  useEffect(() => {
    loadSetup().then(setSetup, () => {});
  }, []);
  if (!setup) return null;
  const notes = setupNotes(setup, where);
  if (!notes.length) return null;
  return (
    <div className="setup-notices">
      {notes.map((n, i) => (
        <p key={i} className={`setup-note ${n.kind}`}>
          {n.text}
        </p>
      ))}
    </div>
  );
}
