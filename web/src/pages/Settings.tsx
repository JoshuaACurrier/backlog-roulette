import { useEffect, useState } from "react";
import { formatDate, getJson, HIDDEN_REASONS, sendJson, type CollectionSummary, type HiddenReason, type Mark, type RandomizerSettings } from "../api";
import { Link } from "../router";
import { hasFriends, session } from "../session";
import { loadLibrary } from "./Library";

export function SettingsPage() {
  const [settings, setSettings] = useState<RandomizerSettings | null>(null);
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [draft, setDraft] = useState<{ excluded: Set<string>; threshold: string; days: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const adopt = (s: RandomizerSettings) => {
    setSettings(s);
    setDraft({ excluded: new Set(s.excludedCollectionIds), threshold: String(s.playtimeThresholdMinutes), days: String(s.notTonightDays) });
  };
  const loadMarks = () => getJson<{ marks: Mark[] }>("/api/marks").then((r) => setMarks(r.marks), () => {});

  const load = () => {
    getJson<RandomizerSettings>("/api/randomizer/settings").then(adopt, (e: Error) => setError(e.message));
    getJson<{ collections: CollectionSummary[] }>("/api/collections").then((r) => setCollections(r.collections), () => {});
    void loadMarks();
  };
  useEffect(load, []);

  if (error) return <p className="bad">{error}</p>;
  if (!settings || !draft) return <p className="muted">Loading…</p>;

  const save = async (body: object, done: string) => {
    setMessage(null);
    setError(null);
    try {
      adopt(await sendJson<RandomizerSettings>("PUT", "/api/randomizer/settings", body));
      setMessage(done);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const toggle = (id: string) => {
    const next = new Set(draft.excluded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setDraft({ ...draft, excluded: next });
  };
  const undo = async (appid: number) => {
    await sendJson("DELETE", `/api/marks/${appid}`).catch(() => {});
    void loadMarks();
  };

  return (
    <div className="status-page">
      <CollectionsUpload count={collections.length} importedAt={collections[0]?.importedAt ?? null} onDone={load} />

      <section className="card">
        <h2>Never offer games from</h2>
        <p className="muted small">
          {settings.excludedCustomized
            ? "Your own choice."
            : "Auto-detected: Hidden, plus collections whose names mean finished or ruled out."}{" "}
          Hidden still comes back when you tick "Include hidden" on the spin page.
        </p>
        <ul className="collections checklist">
          {collections.map((c) => (
            <li key={c.id}>
              <label>
                <input type="checkbox" checked={draft.excluded.has(c.id)} onChange={() => toggle(c.id)} /> {c.name}
                {c.kind === "dynamic" && <span className="muted"> · dynamic</span>}
              </label>
              <span className="muted">{c.count ?? "?"}</span>
            </li>
          ))}
        </ul>
        <div className="row">
          <button className="secondary" onClick={() => save({ excludedCollectionIds: [...draft.excluded] }, "Saved.")}>
            Save
          </button>
          {settings.excludedCustomized && (
            <button className="link" onClick={() => save({ excludedCollectionIds: null }, "Back to the auto-detected list.")}>
              Reset to auto-detected
            </button>
          )}
        </div>
      </section>

      <section className="card">
        <h2>Pool rules</h2>
        <label className="field">
          <span>Counts as unplayed up to</span>
          <input type="number" min={0} max={600} value={draft.threshold} onChange={(e) => setDraft({ ...draft, threshold: e.target.value })} />
          <span className="muted">minutes played (a short launch isn't really playing)</span>
        </label>
        <label className="field">
          <span>"Not tonight" lasts</span>
          <input type="number" min={1} max={365} value={draft.days} onChange={(e) => setDraft({ ...draft, days: e.target.value })} />
          <span className="muted">days</span>
        </label>
        <button
          className="secondary"
          onClick={() => save({ playtimeThresholdMinutes: Number(draft.threshold), notTonightDays: Number(draft.days) }, "Saved.")}
        >
          Save
        </button>
      </section>

      {message && <p className="good">{message}</p>}

      <section className="card">
        <h2>Kept out of the pool</h2>
        {marks.length === 0 ? (
          <p className="muted">Nothing marked Never or Not tonight.</p>
        ) : (
          <ul className="collections">
            {marks.map((m) => (
              <li key={m.appid}>
                <span>
                  <Link to={`/game/${m.appid}`}>{m.name}</Link>
                  <span className="muted"> · {m.kind === "never" ? "Never" : `Not tonight, until ${formatDate(m.until)}`}</span>
                </span>
                <button className="link" onClick={() => undo(m.appid)}>
                  Undo
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {hasFriends() && <HiddenGames />}
    </div>
  );
}

const COLLECTIONS_FILE = "cloud-storage-namespace-1.json";
const COLLECTIONS_FOLDER = String.raw`C:\Program Files (x86)\Steam\userdata`;

/** Steam keeps collections in a file on the PC; this sends it to the server from the browser. */
function CollectionsUpload({ count, importedAt, onDone }: { count: number; importedAt: number | null; onDone: () => void }) {
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null);
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setState(null);
    try {
      let data: unknown;
      try {
        data = JSON.parse(await file.text());
      } catch {
        throw new Error(`That isn't the collections file. It's called ${COLLECTIONS_FILE}.`);
      }
      const r = await sendJson<{ imported: number }>("POST", "/api/collections", data);
      if (r.imported === 0) throw new Error("There were no collections in that file. If several people use Steam on this PC, try another numbered folder.");
      await loadLibrary(true).catch(() => {});
      setState({ ok: true, text: `Added ${r.imported} collections.` });
      onDone();
    } catch (e) {
      setState({ ok: false, text: (e as Error).message });
    }
  };
  return (
    <section className="card">
      <h2>Steam collections</h2>
      <p className="muted small">
        {count ? `${count} collections, last updated ${formatDate(importedAt)}.` : "None yet."} Steam only keeps your collections on your PC. Upload the file
        again whenever you've changed them{session().me.admin && session().own ? ", or let the sync script do it (see the README)" : ""}.
      </p>
      <ol className="muted small steps">
        <li>
          Press the button and go to <code>{COLLECTIONS_FOLDER}</code>
        </li>
        <li>
          Open the numbered folder, then <code>config</code>, then <code>cloudstorage</code>
        </li>
        <li>
          Pick <code>{COLLECTIONS_FILE}</code>
        </li>
      </ol>
      <label className="secondary file-button">
        Upload collections file
        <input
          type="file"
          accept=".json,application/json"
          onChange={(e) => {
            void upload(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </label>
      {state && <p className={state.ok ? "good" : "bad"}>{state.text}</p>}
    </section>
  );
}

/** What friends don't see of this library. */
function HiddenGames() {
  const [games, setGames] = useState<{ appid: number; name: string; reason: HiddenReason }[] | null>(null);
  useEffect(() => {
    getJson<{ hidden: { appid: number; name: string; reason: HiddenReason }[] }>("/api/privacy").then((r) => setGames(r.hidden), () => {});
  }, []);
  if (!games) return null;
  const listed = games.filter((g) => g.reason !== "unchecked");
  const waiting = games.length - listed.length;
  return (
    <section className="card">
      <h2>Hidden from friends</h2>
      <p className="muted small">
        Friends can look at your library, tier list, stats and Wrapped, without these games. To hide another game, open its page.
        {waiting > 0 && ` ${waiting.toLocaleString()} more stay hidden until the server has checked with Steam whether they're private.`}
      </p>
      {listed.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <details>
          <summary>{listed.length.toLocaleString()} {listed.length === 1 ? "game" : "games"}</summary>
          <ul className="collections">
            {listed.map((g) => (
              <li key={g.appid}>
                <Link to={`/game/${g.appid}`}>{g.name}</Link>
                <span className="muted">{HIDDEN_REASONS[g.reason]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
