import { useCallback, useEffect, useState } from "react";
import { getJson, type Me } from "./api";
import { AdminPage } from "./pages/Admin";
import { GamePage } from "./pages/Game";
import { HistoryPage } from "./pages/History";
import { LibraryPage } from "./pages/Library";
import { SettingsPage } from "./pages/Settings";
import { SpinPage } from "./pages/Spin";
import { StatsPage } from "./pages/Stats";
import { StatusPage } from "./pages/Status";
import { TiersPage } from "./pages/Tiers";
import { WrappedPage } from "./pages/Wrapped";
import { Link, navigate, setBase, useLocation } from "./router";
import { setSession } from "./session";

/** Addresses from before everyone had their own page: /library, /game/620 and so on. */
const OLD_PATH = /^\/(game|library|spin|tiers|wrapped|stats|history|settings|status)(\/|$)/;

/** Finds out who's signed in, then opens the page the address names: /<username>/... or /admin. */
export function App() {
  const { fullPath } = useLocation();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadMe = useCallback(() => getJson<Me>("/api/me").then(setMe, (e: Error) => setError(e.message)), []);
  useEffect(() => void loadMe(), [loadMe]);

  const home = me?.username ? `/${me.username}` : null;
  const redirect = home && (fullPath === "/" || OLD_PATH.test(fullPath)) ? `${home}${fullPath === "/" ? "/" : fullPath}` : null;
  useEffect(() => {
    if (redirect) navigate(redirect + location.search, { replace: true, absolute: true });
  }, [redirect]);

  if (error) return <Notice>Can't reach the server: {error}</Notice>;
  if (!me || redirect) return null;
  if (!me.member) return <Notice>There's no page for your account on this server yet. Ask its owner to add the email address you signed in with.</Notice>;

  const [, first = ""] = fullPath.split("/");
  const isAdmin = first === "admin";
  const person = me.people.find((p) => p.username === (isAdmin ? me.username : first.toLowerCase()));
  if (!person || (isAdmin && !me.admin)) {
    return (
      <Notice>
        Nothing here.{" "}
        <Link to={`${home}/`} absolute>
          Go to your page
        </Link>
      </Notice>
    );
  }
  const own = person.username === me.username;
  setBase(`/${person.username}`);
  setSession({ me, person, own, canEdit: own || me.admin });
  return <Shell key={person.username} me={me} person={person} own={own} admin={isAdmin} reload={loadMe} />;
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <main className="page">
      <h1>Backlog Roulette</h1>
      <p className="muted">{children}</p>
    </main>
  );
}

function Shell({ me, person, own, admin, reload }: { me: Me; person: Me["people"][number]; own: boolean; admin: boolean; reload: () => Promise<unknown> }) {
  const { path } = useLocation();
  const canEdit = own || me.admin;
  const game = path.match(/^\/game\/(\d+)\/?$/);
  const inLibrary = !admin && (path === "/" || path.startsWith("/library") || Boolean(game));
  const page = admin ? (
    <AdminPage onChange={reload} />
  ) : game ? (
    <GamePage appid={Number(game[1])} />
  ) : path === "/tiers" ? (
    <TiersPage />
  ) : path === "/wrapped" ? (
    <WrappedPage />
  ) : path === "/stats" ? (
    <StatsPage />
  ) : inLibrary ? (
    <LibraryPage />
  ) : canEdit && path === "/spin" ? (
    <SpinPage />
  ) : canEdit && path === "/history" ? (
    <HistoryPage />
  ) : canEdit && path === "/settings" ? (
    <SettingsPage />
  ) : canEdit && path === "/status" ? (
    <StatusPage />
  ) : (
    <p className="muted">
      Nothing here. <Link to="/">Back to the library</Link>
    </p>
  );
  const tab = (to: string, label: string, active: boolean) => (
    <Link to={to} className={active ? "on" : ""}>
      {label}
    </Link>
  );
  const at = (p: string) => !admin && path === p;

  return (
    <>
      <nav className="topnav">
        <Link to={`/${me.username}/`} absolute className="brand">
          Backlog Roulette
        </Link>
        {me.people.length > 1 && (
          <select
            className="whose"
            value={person.username}
            onChange={(e) => navigate(`/${e.target.value}${!admin && /^\/(tiers|stats|wrapped)$/.test(path) ? path : "/"}`, { absolute: true })}
            aria-label="Whose page"
          >
            {[...me.people]
              .sort((a, b) => Number(b.username === me.username) - Number(a.username === me.username) || a.name.localeCompare(b.name))
              .map((p) => (
                <option key={p.username} value={p.username}>
                  {p.name}
                  {p.username === me.username ? " (you)" : ""}
                </option>
              ))}
          </select>
        )}
        {tab("/library", "Library", inLibrary)}
        {tab("/tiers", "Tier list", at("/tiers"))}
        {tab("/stats", "Stats", at("/stats"))}
        {tab("/wrapped", "Wrapped", at("/wrapped"))}
        {canEdit && tab("/history", "History", at("/history"))}
        {canEdit && tab("/settings", "Settings", at("/settings"))}
        {canEdit && tab("/status", "Status", at("/status"))}
        {me.admin && (
          <Link to="/admin" absolute className={admin ? "on" : ""}>
            People
          </Link>
        )}
        {canEdit && (
          <Link to="/spin" className={`spin-mini${at("/spin") ? " on" : ""}`}>
            Spin
          </Link>
        )}
      </nav>
      <main className="page">
        {!own && !admin && (
          <p className={`whose-note${me.admin ? " admin" : ""}`}>
            {me.admin ? (
              <>
                You're on <b>{person.name}'s</b> page as the admin: changes here change their page.
              </>
            ) : (
              <>
                You're looking at <b>{person.name}'s</b> page.
              </>
            )}
          </p>
        )}
        {page}
      </main>
    </>
  );
}
