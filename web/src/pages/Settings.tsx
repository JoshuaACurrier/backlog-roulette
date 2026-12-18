import { useEffect, useState } from "react";
import { formatDate, getJson, sendJson, type CollectionSummary, type Mark, type RandomizerSettings } from "../api";
import { Link } from "../router";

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

  useEffect(() => {
    getJson<RandomizerSettings>("/api/randomizer/settings").then(adopt, (e: Error) => setError(e.message));
    getJson<{ collections: CollectionSummary[] }>("/api/collections").then((r) => setCollections(r.collections), () => {});
    void loadMarks();
  }, []);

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
    </div>
  );
}
