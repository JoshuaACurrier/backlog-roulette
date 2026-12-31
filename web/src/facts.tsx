import type { Coop, CoopType, GameDetail, GameTime } from "./api";

/** Fewer submissions than this, and IGDB's average is a rough guess. */
export const FEW_SUBMISSIONS = 5;

export const COOP_LABELS: Record<CoopType | "any", string> = {
  any: "Any co-op",
  online: "Online co-op",
  local: "Local co-op",
  lan: "LAN co-op",
};

export function formatHours(seconds: number): string {
  const h = seconds / 3600;
  if (h < 1) return `${Math.max(1, Math.round(seconds / 60))} min`;
  return `${h < 10 ? Number(h.toFixed(1)) : Math.round(h).toLocaleString()} h`;
}

/** "Online (up to 4)", "Local", "Campaign"… A blank from IGDB says nothing, so only the yeses are listed. */
export function coopParts(coop: Coop): string[] {
  const kind = (t: CoopType) => {
    const max = t === "online" ? coop.onlineMax : t === "local" ? coop.localMax : null;
    const name = t === "lan" ? "LAN" : t === "online" ? "Online" : "Local";
    return max ? `${name} (up to ${max})` : name;
  };
  return [
    ...(coop.types.length ? coop.types.map(kind) : ["Yes"]),
    ...(coop.campaign ? ["Campaign"] : []),
    ...(coop.dropIn ? ["Drop-in"] : []),
    ...(coop.splitScreen ? ["Split screen"] : []),
  ];
}

/** One line for the spin's reveal: "About 10 h to beat · Co-op: Online (up to 4), Campaign". */
export function quickFacts(d: GameDetail): string {
  const time = d.time && (d.time.normal ?? d.time.rushed);
  return [
    time ? `${d.time!.submissions < FEW_SUBMISSIONS ? "Roughly" : "About"} ${formatHours(time)} to beat` : null,
    d.coop ? `Co-op: ${coopParts(d.coop).join(", ")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function TimeRows({ time }: { time: GameTime }) {
  const rows = (
    [
      ["Rushed", time.rushed, "Straight to the credits"],
      ["Normal", time.normal, "With some of the extras"],
      ["100%", time.complete, "Everything"],
    ] as const
  ).filter(([, s]) => s);
  return (
    <>
      <dl>
        {rows.map(([label, s, title]) => (
          <div key={label} className="fact-row" title={title}>
            <dt>{label}</dt>
            <dd>{formatHours(s!)}</dd>
          </div>
        ))}
      </dl>
      <p className="muted small">
        {time.submissions < FEW_SUBMISSIONS && "Rough estimate: "}
        {time.submissions.toLocaleString()} {time.submissions === 1 ? "submission" : "submissions"}
      </p>
    </>
  );
}

/** The game page's time to beat and co-op sections, with searches on the sites that know more. */
export function PlayFacts({ game }: { game: GameDetail }) {
  // Trademark signs trip up both searches.
  const name = game.name.replace(/[™®©]/g, "").trim();
  const isGame = game.type === null || game.type === "game" || game.type === "mod";
  if (!isGame && !game.time && !game.coop) return null;
  return (
    <div className="play-facts">
      <h2>Time to beat</h2>
      {game.time ? <TimeRows time={game.time} /> : <p className="muted small">No estimate.</p>}
      <p className="small">
        <a href={`https://howlongtobeat.com/?q=${encodeURIComponent(name)}`} target="_blank" rel="noreferrer">
          Search HowLongToBeat
        </a>
      </p>
      {game.coop && (
        <>
          <h2>Co-op</h2>
          <div className="chips">
            {coopParts(game.coop).map((p) => (
              <span key={p} className="chip">
                {p}
              </span>
            ))}
          </div>
          <p className="small">
            <a href={`https://duckduckgo.com/?q=${encodeURIComponent(`site:co-optimus.com ${name}`)}`} target="_blank" rel="noreferrer">
              Find on Co-Optimus
            </a>
          </p>
        </>
      )}
      {(game.time || game.coop) && (
        <p className="muted small">
          {game.time ? "Times" : "Co-op details"}
          {game.time && game.coop ? " and co-op details" : ""} from{" "}
          <a href="https://www.igdb.com" target="_blank" rel="noreferrer">
            IGDB
          </a>
          {game.coop ? " and Steam" : ""}.
        </p>
      )}
    </div>
  );
}
