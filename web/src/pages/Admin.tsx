import { useEffect, useState, type FormEvent } from "react";
import { formatDate, getJson, sendJson, type AdminUser, type SteamLookup } from "../api";
import { Link } from "../router";

interface People {
  authMode: string;
  adminEmailSet: boolean;
  users: AdminUser[];
}

/** A page name from a Steam name: lower case, and only what an address allows. */
const slug = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);

/** The admin's page: who has a page here, and adding someone. `onChange` refreshes the menu. */
export function AdminPage({ onChange }: { onChange: () => Promise<unknown> }) {
  const [people, setPeople] = useState<People | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => getJson<People>("/api/admin/users").then(setPeople, (e: Error) => setError(e.message));
  useEffect(() => {
    void load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, []);
  const changed = async () => {
    await Promise.all([load(), onChange()]);
  };

  if (error && !people) return <p className="bad">{error}</p>;
  if (!people) return <p className="muted">Loading…</p>;
  const access = people.authMode === "cloudflare-access";
  return (
    <div className="status-page admin-page">
      <h1>People</h1>
      {!access && (
        <p className="setup-note info">This server has no login, so everyone who can reach it can change every page. Friends need the Cloudflare Access login.</p>
      )}
      {access && !people.adminEmailSet && (
        <p className="setup-note bad">Set ADMIN_EMAIL on the server to the address you sign in with, then restart it. You can add friends after that.</p>
      )}
      <AddPerson access={access} disabled={access && !people.adminEmailSet} onAdded={changed} />
      <section className="card">
        <h2>Who has a page</h2>
        <ul className="people">
          {people.users.map((u) => (
            <Person key={u.steamId} user={u} access={access} onChanged={changed} />
          ))}
        </ul>
      </section>
    </div>
  );
}

function AddPerson({ access, disabled, onAdded }: { access: boolean; disabled: boolean; onAdded: () => Promise<void> }) {
  const [steam, setSteam] = useState("");
  const [found, setFound] = useState<SteamLookup | null>(null);
  const [form, setForm] = useState({ username: "", name: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<{ username: string; name: string; email: string } | null>(null);

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const lookup = (e: FormEvent) => {
    e.preventDefault();
    setAdded(null);
    void attempt(async () => {
      setFound(null);
      const r = await sendJson<SteamLookup>("POST", "/api/admin/lookup", { steam });
      setFound(r);
      setForm({ username: slug(r.name), name: r.name, email: "" });
    });
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void attempt(async () => {
      const u = await sendJson<AdminUser>("POST", "/api/admin/users", { steamId: found!.steamId, ...form });
      setAdded({ username: u.username, name: u.name, email: u.email ?? "" });
      setFound(null);
      setSteam("");
      await onAdded();
    });
  };

  return (
    <section className="card">
      <h2>Add a friend</h2>
      <form className="field" onSubmit={lookup}>
        <input
          type="text"
          className="wide"
          placeholder="Steam ID, profile address or custom name"
          value={steam}
          onChange={(e) => setSteam(e.target.value)}
          aria-label="Steam ID, profile address or custom name"
          disabled={disabled}
        />
        <button className="secondary" disabled={disabled || busy || !steam.trim()}>
          {busy && !found ? "Looking…" : "Look up"}
        </button>
      </form>
      {found && (
        <form onSubmit={add}>
          <p>
            <b>{found.name || "No name"}</b> <span className="muted">· {found.steamId}</span>
            <br />
            {found.games ? (
              <span className="good">{found.games.toLocaleString()} games visible</span>
            ) : (
              <span className="bad">
                Steam isn't sharing their games. They need to set <b>Game details</b> to <b>Public</b> (Edit Profile → Privacy Settings). You can add them
                now, and their games will arrive with a later sync.
              </span>
            )}
          </p>
          <label className="field">
            <span className="label">Page name</span>
            <input type="text" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} required />
            <span className="muted">
              {location.host}/{form.username || "…"}/
            </span>
          </label>
          <label className="field">
            <span className="label">Display name</span>
            <input type="text" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="field">
            <span className="label">Email</span>
            <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required={access} />
            <span className="muted">what they sign in with</span>
          </label>
          <div className="row">
            <button className="secondary" disabled={busy}>
              {busy ? "Adding…" : `Add ${form.name || "them"}`}
            </button>
            <button type="button" className="link" onClick={() => setFound(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && <p className="bad">{error}</p>}
      {added && (
        <div className="setup-note info">
          <p>
            <b>{added.name}</b> has a page: <Link to={`/${added.username}/`} absolute>{`${location.origin}/${added.username}/`}</Link>. Their games are syncing now;
            store details fill in over the next while.
          </p>
          {access && (
            <p>
              <b>One more step:</b> add {added.email} to your Cloudflare Access policy, or Cloudflare won't let them reach the site.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Person({ user, access, onChanged }: { user: AdminUser; access: boolean; onChanged: () => Promise<void> }) {
  const [form, setForm] = useState<{ username: string; name: string; email: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setForm(null);
      setConfirming(false);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const path = `/api/admin/users/${user.username}`;

  return (
    <li>
      <div className="person-head">
        <span>
          <Link to={`/${user.username}/`} absolute>
            <b>{user.name}</b>
          </Link>{" "}
          <span className="muted">
            /{user.username}/{user.owner ? " · you" : ""}
          </span>
          <br />
          <span className="muted small">
            {[
              user.owner ? null : (user.email ?? "no email"),
              `${user.games.toLocaleString()} games`,
              user.syncedAt ? `synced ${formatDate(user.syncedAt)}` : user.syncError ? null : "waiting for the first sync",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        {!form && !confirming && (
          <span className="person-actions">
            <button className="link" onClick={() => setForm({ username: user.username, name: user.name, email: user.email ?? "" })}>
              Edit
            </button>
            {!user.owner && (
              <button className="link" onClick={() => setConfirming(true)}>
                Remove
              </button>
            )}
          </span>
        )}
      </div>
      {user.syncError && <p className="bad small">Last sync failed: {user.syncError}</p>}
      {form && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void attempt(() => sendJson("PATCH", path, user.owner ? { username: form.username, name: form.name } : form));
          }}
        >
          <label className="field">
            <span className="label">Page name</span>
            <input type="text" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} required />
            <span className="muted">changing it breaks links to the old one</span>
          </label>
          <label className="field">
            <span className="label">Display name</span>
            <input type="text" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          {!user.owner && (
            <label className="field">
              <span className="label">Email</span>
              <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required={access} />
            </label>
          )}
          <div className="row">
            <button className="secondary" disabled={busy}>
              Save
            </button>
            <button type="button" className="link" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {confirming && (
        <div>
          <p className="small">
            This deletes {user.name}'s page with their tier list, spin history, settings and stats.
            {access && " Take them out of your Cloudflare Access policy too."}
          </p>
          <div className="row">
            <button className="secondary danger" disabled={busy} onClick={() => attempt(() => sendJson("DELETE", path))}>
              {busy ? "Removing…" : `Remove ${user.name}`}
            </button>
            <button className="link" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="bad small">{error}</p>}
    </li>
  );
}
