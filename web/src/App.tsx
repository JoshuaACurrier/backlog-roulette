import { GamePage } from "./pages/Game";
import { HistoryPage } from "./pages/History";
import { LibraryPage } from "./pages/Library";
import { SettingsPage } from "./pages/Settings";
import { SpinPage } from "./pages/Spin";
import { StatsPage } from "./pages/Stats";
import { StatusPage } from "./pages/Status";
import { TiersPage } from "./pages/Tiers";
import { WrappedPage } from "./pages/Wrapped";
import { Link, useLocation } from "./router";

export function App() {
  const { path } = useLocation();
  const game = path.match(/^\/game\/(\d+)\/?$/);
  const inLibrary = path === "/" || path.startsWith("/library") || Boolean(game);
  const page = game ? (
    <GamePage appid={Number(game[1])} />
  ) : path === "/spin" ? (
    <SpinPage />
  ) : path === "/tiers" ? (
    <TiersPage />
  ) : path === "/wrapped" ? (
    <WrappedPage />
  ) : path === "/stats" ? (
    <StatsPage />
  ) : path === "/history" ? (
    <HistoryPage />
  ) : path === "/settings" ? (
    <SettingsPage />
  ) : path === "/status" ? (
    <StatusPage />
  ) : inLibrary ? (
    <LibraryPage />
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

  return (
    <>
      <nav className="topnav">
        <Link to="/" className="brand">
          Backlog Roulette
        </Link>
        {tab("/library", "Library", inLibrary)}
        {tab("/tiers", "Tier list", path === "/tiers")}
        {tab("/stats", "Stats", path === "/stats")}
        {tab("/wrapped", "Wrapped", path === "/wrapped")}
        {tab("/history", "History", path === "/history")}
        {tab("/settings", "Settings", path === "/settings")}
        {tab("/status", "Status", path === "/status")}
        <Link to="/spin" className={`spin-mini${path === "/spin" ? " on" : ""}`}>
          Spin
        </Link>
      </nav>
      <main className="page">{page}</main>
    </>
  );
}
