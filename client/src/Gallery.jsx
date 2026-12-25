import { useEffect, useState } from 'react';
import { listPublicMaps, getPublicMap } from './auth';

// The community gallery: every map players have shared. Browsing and playing
// are public — no account needed. Building/sharing happens in Map Maker.
export default function Gallery({ onPlay, onExit }) {
  const [maps, setMaps] = useState(null);
  const [busy, setBusy] = useState(null); // id currently loading to play

  useEffect(() => {
    let alive = true;
    listPublicMaps().then((m) => { if (alive) setMaps(m); });
    return () => { alive = false; };
  }, []);

  const play = async (m) => {
    setBusy(m.id);
    const full = await getPublicMap(m.id);
    setBusy(null);
    if (!full?.def) return;
    onPlay(full.def);
  };

  return (
    <div className="center-stage">
      <div className="career-card">
        <div className="career-head">
          <button className="ghost small" onClick={onExit}>← Home</button>
          <span className="cw-title">🌍 community maps</span>
        </div>
        <h2 className="career-h">Maps players have shared</h2>
        <p className="tag" style={{ marginTop: -4 }}>
          Hunt the phantom on maps built by other players. Make your own in Map Maker and
          tap “Share to community” to add it here.
        </p>

        <div className="career-scroll" style={{ marginTop: 10 }}>
          {maps === null && <p className="hint">Loading shared maps…</p>}
          {maps && maps.length === 0 && (
            <p className="hint">No shared maps yet — build one in Map Maker and be the first to share it.</p>
          )}
          {maps && maps.length > 0 && (
            <div className="gal-grid">
              {maps.map((m) => (
                <div className="gal-card" key={m.id}>
                  <div className="gal-top">
                    <span className="gal-veh">{m.vehicle === 'bus' ? '🚌' : '🚆'}</span>
                    <div className="gal-meta">
                      <div className="gal-name">{m.name}</div>
                      <div className="gal-by">by {m.author}</div>
                    </div>
                  </div>
                  <div className="gal-stat">{m.stationCount} stops · {m.lineCount} line{m.lineCount === 1 ? '' : 's'}</div>
                  <button className="small" disabled={busy === m.id} onClick={() => play(m)}>
                    {busy === m.id ? 'Loading…' : '▶ Play'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
