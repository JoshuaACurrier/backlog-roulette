import { useEffect, useState } from "react";
import { formatDate, formatPlaytime, getJson, imageUrl, saveTier, type GameDetail, type Tier, DECK_LABELS } from "../api";
import { Link } from "../router";
import { TierButtons } from "./Tiers";
import { Lightbox } from "../Lightbox";
import { PlayFacts } from "../facts";
import { AchievementsPanel } from "./AchievementsPanel";

export function GamePage({ appid }: { appid: number }) {
  const [game, setGame] = useState<GameDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [heroBroken, setHeroBroken] = useState(false);
  const [tierError, setTierError] = useState<string | null>(null);
  const [shot, setShot] = useState<number | null>(null);

  useEffect(() => {
    setGame(null);
    setError(null);
    setHeroBroken(false);
    setShot(null);
    getJson<GameDetail>(`/api/games/${appid}`).then(setGame, (e: Error) => setError(e.message));
  }, [appid]);

  if (error) return <p className="bad">{error}</p>;
  if (!game) return <p className="muted">Loading…</p>;

  const hero = imageUrl(game.appid, "hero", game.img.hero);
  const header = imageUrl(game.appid, "header", game.img.header);
  const people = [...new Set([...game.developers, ...game.publishers])];
  const pickTier = (tier: Tier | null) => {
    const before = game.tier;
    setTierError(null);
    setGame({ ...game, tier });
    saveTier(game.appid, tier).catch((e: Error) => {
      setTierError(e.message);
      setGame((g) => g && { ...g, tier: before });
    });
  };

  return (
    <article className="game">
      <div className="hero">
        {hero && !heroBroken ? <img src={hero} alt="" onError={() => setHeroBroken(true)} /> : <div className="hero-blank" />}
        <div className="hero-text">
          <h1>{game.name}</h1>
          {people.length > 0 && <p className="muted">{people.join(" · ")}</p>}
        </div>
      </div>

      <div className="game-actions">
        <a className="play" href={`steam://run/${game.appid}`}>
          Play
        </a>
        <a className="secondary" href={`https://store.steampowered.com/app/${game.appid}`} target="_blank" rel="noreferrer">
          Store page
        </a>
        {game.website && (
          <a className="secondary" href={game.website} target="_blank" rel="noreferrer">
            Website
          </a>
        )}
        {game.owned && (
          <div className="game-tier">
            <TierButtons current={game.tier} onPick={pickTier} />
            <Link className="small" to={`/tiers?game=${game.appid}`}>
              Tier list →
            </Link>
          </div>
        )}
      </div>
      {tierError && <p className="bad small">{tierError}</p>}

      <div className="game-body">
        <div className="game-main">
          {game.shortDescription && <p className="lead">{game.shortDescription}</p>}
          {!game.storeLoaded && <p className="muted">Store page not loaded yet: the background crawl will get to it.</p>}
          {game.screenshots.length > 0 && (
            <div className="shots">
              {game.screenshots.map((s) => (
                <button key={s.index} className="shot" onClick={() => setShot(s.index)} aria-label={`Open screenshot ${s.index + 1}`}>
                  <img src={`/api/img/${game.appid}/shot/${s.index}`} alt={`Screenshot ${s.index + 1}`} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {shot !== null && (
            <Lightbox appid={game.appid} indexes={game.screenshots.map((s) => s.index)} start={shot} onClose={() => setShot(null)} />
          )}
          {game.owned && <AchievementsPanel appid={game.appid} />}
          {game.about && <p className="about">{game.about}</p>}
        </div>

        <aside className="game-side card">
          {header && <img className="header-img" src={header} alt="" />}
          <dl>
            <dt>Playtime</dt>
            <dd>{formatPlaytime(game.playtime)}</dd>
            <dt>Last played</dt>
            <dd>{formatDate(game.lastPlayed)}</dd>
            <dt>Released</dt>
            <dd>{game.release ?? "—"}</dd>
            {game.deckCompat ? (
              <>
                <dt>Steam Deck</dt>
                <dd>
                  <span className={`deck-badge deck-${game.deckCompat}`}>{DECK_LABELS[game.deckCompat]?.replace("Deck ", "") ?? "Unknown"}</span>
                </dd>
              </>
            ) : null}
            {game.reviews && (
              <>
                <dt>Reviews</dt>
                <dd>
                  {game.reviews.percent}% positive
                  <div className="muted small">
                    {[game.reviews.label, `${game.reviews.count.toLocaleString()} on Steam`].filter(Boolean).join(" · ")}
                  </div>
                </dd>
              </>
            )}
            {game.metacritic !== null && (
              <>
                <dt>Metacritic</dt>
                <dd>{game.metacritic}</dd>
              </>
            )}
            {game.genres.length > 0 && (
              <>
                <dt>Genres</dt>
                <dd>{game.genres.join(", ")}</dd>
              </>
            )}
            {game.type && game.type !== "game" && (
              <>
                <dt>Type</dt>
                <dd>{game.type}</dd>
              </>
            )}
          </dl>
          <PlayFacts game={game} />
          {game.collections.length > 0 && (
            <>
              <h2>Collections</h2>
              <div className="chips">
                {game.collections.map((c) => (
                  <Link key={c.id} className="chip" to={`/library?col=${encodeURIComponent(c.id)}`}>
                    {c.name}
                  </Link>
                ))}
              </div>
            </>
          )}
          {game.tags.length > 0 && (
            <>
              <h2>Tags</h2>
              <div className="chips">
                {game.tags.map((t) => (
                  <Link key={t.id} className="chip" to={`/library?tags=${t.id}`}>
                    {t.name}
                  </Link>
                ))}
              </div>
            </>
          )}
        </aside>
      </div>
    </article>
  );
}
