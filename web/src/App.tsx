import { GamePage } from "./pages/Game";
import { LibraryPage } from "./pages/Library";
import { StatusPage } from "./pages/Status";
import { Link, useLocation } from "./router";

export function App() {
  const { path } = useLocation();
  const game = path.match(/^\/game\/(\d+)\/?$/);
  const page = game ? (
    <GamePage appid={Number(game[1])} />
  ) : path === "/status" ? (
    <StatusPage />
  ) : path === "/" || path.startsWith("/library") ? (
    <LibraryPage />
  ) : (
    <p className="muted">Nothing here. <Link to="/">Back to the library</Link></p>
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
        {tab("/library", "Library", path === "/" || path.startsWith("/library") || Boolean(game))}
        {tab("/status", "Status", path === "/status")}
        <button className="spin-mini" disabled title="The randomizer arrives in M3">
          Spin
        </button>
      </nav>
      <main className="page">{page}</main>
    </>
  );
}
