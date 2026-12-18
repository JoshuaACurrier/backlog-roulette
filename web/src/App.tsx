import { GamePage } from "./pages/Game";
import { HistoryPage } from "./pages/History";
import { LibraryPage } from "./pages/Library";
import { SettingsPage } from "./pages/Settings";
import { SpinPage } from "./pages/Spin";
import { StatusPage } from "./pages/Status";
import { TiersPage } from "./pages/Tiers";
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
