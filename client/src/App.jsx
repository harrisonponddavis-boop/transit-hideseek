import { useEffect, useMemo, useRef, useState } from 'react';
import { socket, send, streetViewUrl } from './socket';
import { metersBetween, possibleStations, geoConstraints } from './solver';
import MapView from './MapView';
import StreetViewPanel from './StreetViewPanel';
import MiniMap from './MiniMap';
import ImmersiveView from './ImmersiveView';
import { loadStudyQuestions, saveStudyQuestions } from './study';
import {
  getUsername, isSignedIn, register, login, clearSession,
  fetchMyData, saveMyData, recordGame, submitScore,
} from './auth';
import CareerHub, { CareerReward } from './CareerHub';
import Leaderboard from './Leaderboard';
import Tutorial from './Tutorial';
import MapMaker from './MapMaker';
import Gallery from './Gallery';
import { loadGoogleMaps } from './maps-loader';
import { getPublicMap } from './auth';
import { buildCustomNetwork } from './custommap';
import {
  loadCareer, saveCareerLocal, normalizeCareer, starsFor, payoutFor,
  effectiveBonusCoins, JOBS,
} from './career';

const RADAR_OPTIONS = [
  { km: 0.5, cost: 5 },
  { km: 1, cost: 4 },
  { km: 2, cost: 3 },
  { km: 5, cost: 2 },
];
const ENDGAME_RADAR = [
  { km: 0.1, label: '100m', cost: 7 },
  { km: 0.25, label: '250m', cost: 6 },
];

export default function App() {
  const [state, setState] = useState(null); // server view of the game
  const [network, setNetwork] = useState(null);
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('ths-map-theme') || 'light');
  const [embedKey, setEmbedKey] = useState('');
  const [immersive, setImmersive] = useState(true); // seeker's default main screen
  const [user, setUser] = useState(() => getUsername() || null); // signed-in username
  const [accounts, setAccounts] = useState(false); // is the account system live?
  const [careerMode, setCareerMode] = useState(false); // showing the career hub
  const [boardMode, setBoardMode] = useState(false); // showing the leaderboards
  const [tutorialMode, setTutorialMode] = useState(false); // running the interactive tutorial
  const [makerMode, setMakerMode] = useState(false); // showing the map maker
  const [galleryMode, setGalleryMode] = useState(false); // showing the community gallery
  const [curseCamOpen, setCurseCamOpen] = useState(false); // expert-mode curse proof camera
  const [aiEnabled, setAiEnabled] = useState(false); // server has an Anthropic key (expert mode)
  const [career, setCareer] = useState(() => loadCareer()); // career/story profile
  const [careerReward, setCareerReward] = useState(null); // { job, stars, payout }
  const [activeJob, setActiveJob] = useState(null); // career job being played (for mission UI)
  const activeJobRef = useRef(null); // the career job currently being played
  const syncedRef = useRef(false); // don't push prefs to the server before first pull
  const recordedRef = useRef(false); // record each finished game's stats only once

  // Persist the career profile locally and, when signed in, to the account.
  const commitCareer = (next) => {
    setCareer(next);
    saveCareerLocal(next);
    if (isSignedIn()) saveMyData({ career: next });
  };

  useEffect(() => {
    socket.on('state', setState);
    fetch('/config').then((r) => r.json()).then((c) => {
      setEmbedKey(c.embedKey || '');
      setAccounts(!!c.accounts);
      setAiEnabled(!!c.ai);
    }).catch(() => {});
    return () => socket.off('state', setState);
  }, []);

  // On load, if we hold a session token, pull the account's data down. The
  // server is the source of truth for a signed-in player.
  useEffect(() => {
    if (!isSignedIn()) { syncedRef.current = true; return; }
    (async () => {
      const data = await fetchMyData();
      if (!data) { setUser(null); }
      else {
        if (Array.isArray(data.studyQuestions)) saveStudyQuestions(data.studyQuestions);
        if (data.prefs?.mapTheme) setTheme(data.prefs.mapTheme);
        if (data.career && Object.keys(data.career).length) {
          const c = normalizeCareer(data.career);
          setCareer(c); saveCareerLocal(c);
        }
      }
      syncedRef.current = true;
    })();
  }, []);

  // Mirror the equipped dot colour to localStorage so the maps can read it.
  useEffect(() => { saveCareerLocal(career); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Award cash + stars when a career job is won (solo end == found the target).
  useEffect(() => {
    const job = activeJobRef.current;
    if (state?.phase === 'ended' && job && !careerReward) {
      const stars = starsFor(job, state.clock);
      const prev = career.jobs?.[job.id]?.stars || 0;
      const payout = payoutFor(job, stars, prev);
      const nextJobs = { ...(career.jobs || {}), [job.id]: { stars: Math.max(stars, prev) } };
      commitCareer({ ...career, cash: career.cash + payout, jobs: nextJobs });
      setCareerReward({ job, stars, payout });
    }
  }, [state?.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sign in / create account succeeded: adopt the session and reconcile data.
  const handleAuthed = async (username) => {
    setUser(username);
    const localQs = loadStudyQuestions();
    const data = await fetchMyData();
    if (!data) return;
    if ((!data.studyQuestions || data.studyQuestions.length === 0) && localQs.length > 0) {
      // brand-new/empty account but the player wrote questions as a guest — keep them
      await saveMyData({ studyQuestions: localQs });
    } else {
      saveStudyQuestions(data.studyQuestions || []);
    }
    if (data.prefs?.mapTheme) setTheme(data.prefs.mapTheme);
    if (data.career && Object.keys(data.career).length) {
      const c = normalizeCareer(data.career);
      setCareer(c); saveCareerLocal(c);
    }
    syncedRef.current = true;
  };

  const handleLogout = () => { clearSession(); setUser(null); };

  // Interactive tutorial: a controlled, always-winnable guided first hunt.
  const startTutorial = async () => {
    try { localStorage.setItem('ths-seen-help', '1'); } catch { /* ignore */ }
    setImmersive(true);
    const r = await send('createSolo', { name: user || 'Rookie', cityId: 'sf', tutorial: true });
    if (r?.error) { flash(r.error); return; }
    setTutorialMode(true);
  };
  const finishTutorial = () => {
    setTutorialMode(false);
    setState(null);
    setNetwork(null);
  };

  // A shareable "…/?tutorial=1" link drops a friend straight into the tutorial.
  useEffect(() => {
    try {
      if (new URLSearchParams(window.location.search).get('tutorial') === '1') startTutorial();
    } catch { /* ignore */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Play a player-made map: set the network locally, then start a custom solo hunt.
  const playCustomMap = async (def) => {
    setImmersive(true);
    setNetwork(buildCustomNetwork(def));
    setMakerMode(false);
    setGalleryMode(false);
    const r = await send('createSolo', { name: user || 'Seeker', map: def, expert: !!def.expert });
    if (r?.error) { flash(r.error); setState(null); setNetwork(null); }
  };
  // Host a multiplayer room on a player-made map: set the network locally so
  // the host sees it immediately, then open the room (friends join by code).
  const hostCustomMap = async (def) => {
    setNetwork(buildCustomNetwork(def));
    setMakerMode(false);
    const r = await send('create', { name: user || 'Host', map: def });
    if (r?.error) { flash(r.error); setNetwork(null); }
  };
  // Play a shared map by its id (from the gallery or a "…/?map=<id>" link).
  const playPublicMap = async (id) => {
    const m = await getPublicMap(id);
    if (!m?.def) { flash('That shared map was not found — it may have been unpublished'); return; }
    playCustomMap(m.def);
  };

  // A shareable "…/?map=<id>" link drops anyone straight into that shared map.
  useEffect(() => {
    try {
      const id = new URLSearchParams(window.location.search).get('map');
      if (id) playPublicMap(id);
    } catch { /* ignore */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Start a career job: launch a solo hunt in the job's city with any perk bonus.
  const playJob = async (job) => {
    activeJobRef.current = job;
    setActiveJob(job);
    setCareerReward(null);
    const r = await send('createSolo', {
      name: user || 'Agent', cityId: job.city, bonusCoins: effectiveBonusCoins(career),
    });
    if (r?.error) { flash(r.error); activeJobRef.current = null; }
  };
  // "Explore the city" from the story map: an unpaid solo hunt there.
  const playFreeRoam = async (cityId) => {
    activeJobRef.current = null;
    setActiveJob(null);
    const r = await send('createSolo', { name: user || 'Agent', cityId });
    if (r?.error) flash(r.error);
  };
  // Leave a finished job and return to the hub.
  const leaveJob = () => {
    activeJobRef.current = null;
    setActiveJob(null);
    setCareerReward(null);
    setState(null);
    setNetwork(null);
    setCareerMode(true);
  };

  // load the right city's network whenever the game's city is known/changes
  const cityId = state?.cityId;
  const roomCode = state?.code;
  useEffect(() => {
    if (!cityId) return;
    let alive = true;
    if (cityId === 'custom') {
      // Custom map: the host already has the network locally. A joiner doesn't,
      // so pull it from the room (its city isn't in the public city list).
      if (!network && roomCode) {
        fetch(`/room/${roomCode}/network`).then((r) => r.json()).then((n) => alive && n && !n.error && setNetwork(n));
      }
      return () => { alive = false; };
    }
    fetch(`/network/${cityId}`).then((r) => r.json()).then((n) => alive && setNetwork(n));
    return () => { alive = false; };
  }, [cityId, roomCode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // 'satellite' is a map-only style; the overall UI skin stays dark under it.
    document.documentElement.dataset.theme = theme === 'satellite' ? 'dark' : theme;
    localStorage.setItem('ths-map-theme', theme);
    // once we've pulled the account down, keep the server copy of the theme in step
    if (syncedRef.current && isSignedIn()) saveMyData({ prefs: { mapTheme: theme } });
  }, [theme]);

  // When a game finishes, log the result to the signed-in player's lifetime stats.
  useEffect(() => {
    if (state?.phase === 'ended') {
      if (!recordedRef.current && isSignedIn() && state.you?.role === 'seeker') {
        recordedRef.current = true;
        const won = state.feed?.some((f) => f.kind === 'guess' && f.hit);
        recordGame({ won: !!won, coins: state.coins, city: state.cityId });
        // leaderboards: only comparable solo, non-study wins count
        if (won && state.solo && !state.study) submitScore(state.cityId, state.clock);
      }
    } else {
      recordedRef.current = false;
    }
  }, [state?.phase]);

  const flash = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };
  const act = async (event, data) => {
    const r = await send(event, data);
    if (r?.error) flash(r.error);
    if (r?.gone) { setState(null); setNetwork(null); } // server lost the room — back to home
    return r;
  };

  const seekerSeeking = state && state.phase === 'seeking' && state.you.role === 'seeker';
  const activeCurse = seekerSeeking ? state.activeCurse : null;

  // close the proof camera once the curse lifts (cleared or given up)
  useEffect(() => { if (!activeCurse) setCurseCamOpen(false); }, [activeCurse]);

  const submitCurseProof = (pov) => act('curseProof', pov);
  const giveUpCurse = async () => { setCurseCamOpen(false); await act('giveUpCurse'); };

  let view, immersiveActive = false;
  if (!state && makerMode) view = <MapMaker user={user} accounts={accounts} aiEnabled={aiEnabled} onPlay={playCustomMap} onHost={hostCustomMap} onExit={() => setMakerMode(false)} />;
  else if (!state && galleryMode) view = <Gallery onPlay={playCustomMap} onExit={() => setGalleryMode(false)} />;
  else if (!state && careerMode) view = <CareerHub career={career} commit={commitCareer} onPlayJob={playJob} onFreeRoam={playFreeRoam} onExit={() => setCareerMode(false)} />;
  else if (!state && boardMode) view = <Leaderboard user={user} onExit={() => setBoardMode(false)} />;
  else if (!state) view = <Home flash={flash} user={user} accounts={accounts} aiEnabled={aiEnabled} onAuthed={handleAuthed} onLogout={handleLogout}
    onCareer={() => setCareerMode(true)} onBoard={() => setBoardMode(true)} onTutorial={startTutorial} onMaker={() => setMakerMode(true)} onGallery={() => setGalleryMode(true)} />;
  else if (state.phase === 'lobby') view = <Lobby state={state} act={act} />;
  else if (state.phase === 'hiding')
    view = state.you.role === 'hider'
      ? <HideSetup network={network} act={act} theme={theme} setTheme={setTheme} />
      : <WaitingBoard text={`The hider is choosing a spot somewhere in ${network?.name || 'the city'}`} />;
  else if (seekerSeeking && immersive && network) {
    immersiveActive = true;
    view = <ImmersiveView state={state} network={network} act={act} embedKey={embedKey} job={activeJob} onExit={() => setImmersive(false)} />;
  } else {
    view = <GameBoard state={state} network={network} act={act} flash={flash} theme={theme} embedKey={embedKey}
      onEnterImmersive={seekerSeeking ? () => setImmersive(true) : null} />;
  }

  return (
    <div className="shell">
      {!immersiveActive && <Board state={state} network={network} theme={theme} setTheme={setTheme} />}
      {view}
      {careerReward && (
        <CareerReward job={careerReward.job} stars={careerReward.stars} payout={careerReward.payout}
          onContinue={leaveJob} />
      )}
      {activeCurse?.kind === 'scavenger' && (
        <div className="curse-banner">
          <div className="curse-text"><b>⚡ Cursed by the Phantom</b><span>{activeCurse.find} You can't ask or guess until you do.</span></div>
          <div className="curse-actions">
            <button className="small" onClick={() => setCurseCamOpen(true)}>📸 Find it &amp; submit</button>
            <button className="small ghost" onClick={giveUpCurse}>Give up (+15 min)</button>
          </div>
        </div>
      )}
      {activeCurse?.kind === 'constraint' && (
        <div className="curse-banner constraint">
          <div className="curse-text"><b>⚡ Cursed — {activeCurse.name}</b><span>{activeCurse.find} It lifts the moment you comply.</span></div>
        </div>
      )}
      {curseCamOpen && activeCurse?.kind === 'scavenger' && embedKey && state.seekerPos && (
        <CurseCamera
          embedKey={embedKey}
          start={{ lat: state.seekerPos.lat, lng: state.seekerPos.lng }}
          curse={activeCurse}
          onSubmit={submitCurseProof}
          onGiveUp={giveUpCurse}
          onClose={() => setCurseCamOpen(false)}
        />
      )}
      {state && state.phase === 'seeking' && state.you.role === 'hider' && state.expert && !state.solo && (
        <HiderDeck state={state} act={act} />
      )}
      {tutorialMode && state && <Tutorial state={state} network={network} onFinish={finishTutorial} />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function Board({ state, network, theme, setTheme }) {
  const inGame = state && state.phase !== 'lobby' && state.phase !== 'hiding';
  const sub = network?.name ? network.name.toUpperCase() : 'REAL TRANSIT · REAL CITIES';
  return (
    <header className="board">
      <h1>Transit <span>Hide+Seek</span></h1>
      <div className="sub">{sub}</div>
      <div className="stat">
        {inGame && (
          <>
            <div><span className="lbl">Game clock</span><b>{state.clock} min</b></div>
            <div><span className="lbl">Coins</span><b>{state.coins}</b></div>
          </>
        )}
        {state && <div><span className="lbl">Room</span><b>{state.code}</b></div>}
        <button className="ghost small" onClick={() => setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'satellite' : 'light')}>
          {theme === 'light' ? '☾ Night maps' : theme === 'dark' ? '🛰 Satellite' : '☀ Day maps'}
        </button>
      </div>
    </header>
  );
}

function Home({ flash, user, accounts, aiEnabled, onAuthed, onLogout, onCareer, onBoard, onTutorial, onMaker, onGallery }) {
  const [name, setName] = useState(() => user || '');
  const [code, setCode] = useState('');
  const [cities, setCities] = useState([]);
  const [cityId, setCityId] = useState('sf');
  const [expert, setExpertState] = useState(() => { try { return localStorage.getItem('ths-expert') === '1'; } catch { return false; } });
  const setExpert = (v) => { const n = typeof v === 'function' ? v(expert) : v; setExpertState(n); try { localStorage.setItem('ths-expert', n ? '1' : '0'); } catch { /* ignore */ } };
  const [showHelp, setShowHelp] = useState(false);
  const [showWelcome, setShowWelcome] = useState(() => {
    try { return !localStorage.getItem('ths-seen-help'); } catch { return false; }
  });
  const [showStudy, setShowStudy] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const dismissWelcome = () => {
    setShowWelcome(false);
    try { localStorage.setItem('ths-seen-help', '1'); } catch { /* ignore */ }
  };

  useEffect(() => {
    fetch('/cities').then((r) => r.json()).then((list) => {
      setCities(list);
      if (list[0]) setCityId(list[0].id);
    }).catch(() => {});
  }, []);

  const go = async (event, data) => {
    if (!name.trim()) return flash('Enter a name first');
    const r = await send(event, data);
    if (r?.error) flash(r.error);
  };
  return (
    <div className="center-stage">
      <div className="home-card">
        <div className="home-head">
          <div className="home-title">
            <h2>Transit <span>Hide+Seek</span></h2>
            <p className="tag">Now boarding — one player hides near a station. Ride real transit, spend coins on
              questions, and drop a pin within metres of them to win.</p>
          </div>
          {accounts && (
            <div className="account-bar home-acct">
              {user ? (
                <>
                  <span className="acct-who">👤 {user}</span>
                  <button className="ghost small" onClick={onLogout}>Sign out</button>
                </>
              ) : (
                <>
                  <span className="acct-hint">Sign in to save your progress across devices</span>
                  <button className="ghost small" onClick={() => setShowAuth(true)}>Sign in</button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="home-grid">
          <div className="home-setup">
            <div className="field">
              <label>Your name</label>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Andrew" />
            </div>
            <div className="field">
              <label>City</label>
              <div className="city-grid">
                {cities.map((c) => (
                  <button key={c.id} className={`small ${cityId === c.id ? '' : 'ghost'}`}
                    onClick={() => setCityId(c.id)}>
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <label>Expert Mode {aiEnabled ? '' : '(needs AI — unavailable)'}</label>
              <button
                className={`expert-toggle ${expert ? 'on' : 'ghost'}`}
                disabled={!aiEnabled}
                onClick={() => setExpert((v) => !v)}
                title="The Phantom draws a deck of curses & time penalties and plays them on you. Scavenger curses make you find things in Street View — an AI checks your photo."
              >
                <span className="mt-icon">⚡</span>
                <span>{expert ? 'Expert Mode: ON — the Phantom will curse you' : 'Expert Mode: off'}</span>
              </button>
            </div>
            <div className="field">
              <label>Join a friend's game</label>
              <div className="row">
                <input
                  type="text" value={code} placeholder="ROOM CODE" maxLength={4}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  style={{ letterSpacing: '0.3em', textTransform: 'uppercase' }}
                />
                <button className="ghost" onClick={() => go('join', { code, name })}>Join</button>
              </div>
            </div>
          </div>

          <div className="home-modes">
            <label className="modes-label">Choose a mode</label>
            <div className="mode-grid">
              <button className="mode-tile solo" onClick={() => go('createSolo', { name, cityId, expert })}>
                <span className="mt-icon">🕵️</span>
                <span className="mt-name">Hunt the Phantom{expert ? ' ⚡' : ''}</span>
                <span className="mt-sub">{expert ? 'Expert · dodge the curses' : 'Solo · chase an AI hider'}</span>
              </button>
              <button className="mode-tile career" onClick={onCareer}>
                <span className="mt-icon">🎖</span>
                <span className="mt-name">Career / Story</span>
                <span className="mt-sub">Jobs, cash, stars & skins</span>
              </button>
              <button className="mode-tile multi" onClick={() => go('create', { name, cityId, expert })}>
                <span className="mt-icon">👥</span>
                <span className="mt-name">Create a game{expert ? ' ⚡' : ''}</span>
                <span className="mt-sub">{expert ? 'Expert · you draw curses' : 'Play with friends'}</span>
              </button>
              <button className="mode-tile study" onClick={() => go('createSolo', { name, cityId, study: true })}>
                <span className="mt-icon">📝</span>
                <span className="mt-name">Study mode</span>
                <span className="mt-sub">Earn coins on your own quiz</span>
              </button>
              <button className="mode-tile maker" onClick={onMaker}>
                <span className="mt-icon">🗺️</span>
                <span className="mt-name">Map Maker</span>
                <span className="mt-sub">Build, play & share your own</span>
              </button>
              {accounts && (
                <button className="mode-tile community" onClick={onGallery}>
                  <span className="mt-icon">🌍</span>
                  <span className="mt-name">Community Maps</span>
                  <span className="mt-sub">Play maps players have shared</span>
                </button>
              )}
              {accounts && (
                <button className="mode-tile board" onClick={onBoard}>
                  <span className="mt-icon">🏆</span>
                  <span className="mt-name">Leaderboards</span>
                  <span className="mt-sub">Fastest times per city</span>
                </button>
              )}
              <button className="mode-tile help" onClick={onTutorial}>
                <span className="mt-icon">🎓</span>
                <span className="mt-name">How to play</span>
                <span className="mt-sub">Guided first hunt</span>
              </button>
            </div>
            <button className="ghost small home-foot-link" onClick={() => setShowStudy(true)}>
              Edit study questions
            </button>
          </div>
        </div>
      </div>
      {showWelcome && (
        <WelcomeModal
          onStart={() => { dismissWelcome(); onTutorial(); }}
          onSkip={dismissWelcome}
          onSlides={() => { dismissWelcome(); setShowHelp(true); }} />
      )}
      {showHelp && <HowToPlay onClose={() => setShowHelp(false)} />}
      {showStudy && <StudyEditor onClose={() => setShowStudy(false)} signedIn={!!user} />}
      {showAuth && (
        <AuthModal flash={flash} onClose={() => setShowAuth(false)}
          onAuthed={(u) => { onAuthed(u); setShowAuth(false); }} />
      )}
    </div>
  );
}

// Sign in or create an account (username + password). No email required.
function AuthModal({ onClose, onAuthed, flash }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const creating = mode === 'register';

  const submit = async () => {
    if (busy) return;
    setErr('');
    setBusy(true);
    const r = await (creating ? register(username, password) : login(username, password));
    setBusy(false);
    if (r?.error) { setErr(r.error); return; }
    if (r?.ok) { flash(creating ? 'Account created — your data will sync now' : `Welcome back, ${r.username}`); onAuthed(r.username); }
  };

  return (
    <div className="help-overlay" onClick={onClose}>
      <div className="auth-card" onClick={(e) => e.stopPropagation()}>
        <h3 className="help-title" style={{ fontSize: 24 }}>{creating ? 'Create account' : 'Sign in'}</h3>
        <p className="hint" style={{ marginBottom: 14 }}>
          {creating
            ? 'Pick a username and password. No email needed. This saves your study questions and stats so they follow you to any device.'
            : 'Welcome back. Sign in to load your saved questions and stats.'}
        </p>
        <div className="field">
          <label>Username</label>
          <input type="text" value={username} autoCapitalize="none" autoCorrect="off"
            onChange={(e) => setUsername(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submit()} placeholder="3–20 letters or numbers" />
        </div>
        <div className="field">
          <label>Password</label>
          <input type="password" value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submit()} placeholder={creating ? 'at least 6 characters' : 'your password'} />
        </div>
        {err && <p className="auth-err">{err}</p>}
        <button style={{ width: '100%', marginTop: 4 }} disabled={busy} onClick={submit}>
          {busy ? 'One sec…' : creating ? 'Create account' : 'Sign in'}
        </button>
        <button className="ghost small" style={{ width: '100%', marginTop: 10 }}
          onClick={() => { setErr(''); setMode(creating ? 'login' : 'register'); }}>
          {creating ? 'I already have an account — sign in' : "New here? Create an account"}
        </button>
      </div>
    </div>
  );
}

// Author your own multiple-choice questions for study mode (saved in the browser).
function StudyEditor({ onClose, signedIn }) {
  const [questions, setQuestions] = useState(() => loadStudyQuestions());
  const [q, setQ] = useState('');
  const [opts, setOpts] = useState(['', '', '', '']);
  const [correct, setCorrect] = useState(0);

  const persist = (next) => {
    setQuestions(next);
    saveStudyQuestions(next);
    if (signedIn) saveMyData({ studyQuestions: next });
  };
  const add = () => {
    const cleanOpts = opts.map((o) => o.trim()).filter(Boolean);
    if (!q.trim() || cleanOpts.length < 2) return;
    const c = Math.min(correct, cleanOpts.length - 1);
    persist([...questions, { id: Date.now(), q: q.trim(), options: cleanOpts, correct: c }]);
    setQ(''); setOpts(['', '', '', '']); setCorrect(0);
  };
  const remove = (id) => persist(questions.filter((x) => x.id !== id));

  return (
    <div className="help-overlay" onClick={onClose}>
      <div className="study-card" onClick={(e) => e.stopPropagation()}>
        <h3 className="help-title" style={{ fontSize: 24 }}>Study questions</h3>
        <p className="hint" style={{ marginBottom: 14 }}>
          Write your own multiple-choice questions. In study mode you earn coins by answering them right —
          riding is free. {signedIn ? 'Saved to your account.' : 'Saved on this device.'}
        </p>
        <div className="study-list">
          {questions.length === 0 && <p className="hint">No questions yet — add your first below.</p>}
          {questions.map((x) => (
            <div className="study-q" key={x.id}>
              <div className="sq-text"><b>{x.q}</b><span> · answer: {x.options[x.correct]}</span></div>
              <button className="ghost small" onClick={() => remove(x.id)}>✕</button>
            </div>
          ))}
        </div>
        <div className="study-form">
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Question…" />
          {opts.map((o, n) => (
            <div className="study-opt" key={n}>
              <button className={`sq-mark ${correct === n ? 'on' : ''}`} title="Mark correct"
                onClick={() => setCorrect(n)}>{correct === n ? '✓' : ''}</button>
              <input type="text" value={o} placeholder={`Option ${n + 1}${n > 1 ? ' (optional)' : ''}`}
                onChange={(e) => setOpts(opts.map((v, i) => (i === n ? e.target.value : v)))} />
            </div>
          ))}
          <button className="small" style={{ width: '100%', marginTop: 6 }} onClick={add}>Add question</button>
        </div>
        <button className="ghost small" style={{ width: '100%', marginTop: 12 }} onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

const HELP_STEPS = [
  { icon: '🎯', title: 'The goal', body: 'Someone is hiding within a few hundred metres of a transit station. You’re the seeker — track them down and drop a pin within metres of their exact spot to win.' },
  { icon: '🚏', title: 'Ride the transit', body: 'You start at a station in real Street View. Tap the highlighted stop to catch a bus or train, hop on, and tell the driver which stop you want — real travel times apply.' },
  { icon: '📱', title: 'Your field phone', body: 'Open the phone (bottom-right) for three apps: Transit to travel, Maps to plan and see what you’ve ruled out, and Texts to ask the hider questions — they answer from their true location and can’t lie.' },
  { icon: '🪙', title: 'Coins & questions', body: 'You earn coins by riding and walking, and spend them on questions — radar rings, a compass, “same line?”, photos, and more. Each answer greys out part of the map.' },
  { icon: '📍', title: 'The endgame', body: 'Once you’ve found the hider’s station, you switch to a Street View hunt with their photo and a live map beside you. Walk to the exact spot and drop your pin. Closest wins!' },
];

// First-visit welcome — offers the interactive tutorial (replacing the old
// auto-slideshow), with the quick slides still available as a fallback.
function WelcomeModal({ onStart, onSkip, onSlides }) {
  return (
    <div className="help-overlay" onClick={onSkip}>
      <div className="help-card" onClick={(e) => e.stopPropagation()}>
        <div className="help-icon">🚇</div>
        <h3 className="help-title">Welcome aboard</h3>
        <p className="help-body">
          Transit Hide+Seek drops you into real cities and real Street View to hunt a hidden
          player. New here? Take a quick guided hunt — Dispatch will walk you through it.
        </p>
        <div className="help-actions" style={{ flexDirection: 'column', gap: 8 }}>
          <button style={{ width: '100%' }} onClick={onStart}>🎓 Start the guided hunt</button>
          <div className="row" style={{ width: '100%' }}>
            <button className="ghost small" style={{ flex: 1 }} onClick={onSlides}>Just the quick slides</button>
            <button className="ghost small" style={{ flex: 1 }} onClick={onSkip}>Skip</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function HowToPlay({ onClose }) {
  const [i, setI] = useState(0);
  const last = i === HELP_STEPS.length - 1;
  const step = HELP_STEPS[i];
  return (
    <div className="help-overlay" onClick={onClose}>
      <div className="help-card" onClick={(e) => e.stopPropagation()}>
        <div className="help-icon">{step.icon}</div>
        <h3 className="help-title">{step.title}</h3>
        <p className="help-body">{step.body}</p>
        <div className="help-dots">
          {HELP_STEPS.map((_, n) => <span key={n} className={`help-dot ${n === i ? 'on' : ''}`} onClick={() => setI(n)} />)}
        </div>
        <div className="help-actions">
          <button className="ghost small" onClick={onClose}>Skip</button>
          {i > 0 && <button className="ghost small" onClick={() => setI(i - 1)}>Back</button>}
          <button className="small" onClick={() => (last ? onClose() : setI(i + 1))}>{last ? 'Let’s go!' : 'Next'}</button>
        </div>
      </div>
    </div>
  );
}

function Lobby({ state, act }) {
  const isHost = state.you.id === state.hostId;
  const hiders = state.players.filter((p) => p.role === 'hider').length;
  const seekers = state.players.filter((p) => p.role === 'seeker').length;
  return (
    <div className="center-stage">
      <div className="card">
        <h2>The Briefing Room</h2>
        <p className="tag">Share this code. Friends join from any device.</p>
        <div className="code-display">{state.code}</div>
        <div className="roster">
          {state.players.map((p) => (
            <div className="pl" key={p.id}>
              {p.name}{p.id === state.you.id && ' (you)'}
              <span className={`role-chip ${p.role}`}>{p.role}</span>
            </div>
          ))}
        </div>
        <div className="row" style={{ marginBottom: 14 }}>
          <button className="ghost small" onClick={() => act('setRole', { role: 'hider' })}>I'll hide</button>
          <button className="ghost small" onClick={() => act('setRole', { role: 'seeker' })}>I'll seek</button>
        </div>
        <div className="field">
          <label>Tag distance — how close the pin must land{!isHost && ' (host picks)'}</label>
          <div className="row">
            {state.rules.WIN_RADIUS_OPTIONS.map((m) => (
              <button key={m} disabled={!isHost}
                className={`small ${state.rules.WIN_RADIUS_METERS === m ? '' : 'ghost'}`}
                onClick={() => act('setOptions', { winRadius: m })}>
                {m}m
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <label>Expert Mode — the hider draws & plays curses{!isHost && ' (host picks)'}</label>
          <button
            className={`expert-toggle ${state.expert ? 'on' : 'ghost'}`}
            disabled={!isHost}
            onClick={() => act('setOptions', { expert: !state.expert })}
          >
            <span className="mt-icon">⚡</span>
            <span>{state.expert ? 'Expert Mode: ON' : 'Expert Mode: off'}</span>
          </button>
        </div>
        {isHost ? (
          <button style={{ width: '100%' }} disabled={hiders !== 1 || seekers < 1} onClick={() => act('start')}>
            {hiders !== 1 || seekers < 1 ? 'Need 1 hider + 1 seeker' : 'Start the game'}
          </button>
        ) : (
          <p className="hint">Waiting for the host to start<span className="blink-dots" /></p>
        )}
      </div>
    </div>
  );
}

function WaitingBoard({ text }) {
  return (
    <div className="waiting">
      <h2 style={{ fontFamily: 'var(--display)', letterSpacing: '0.14em', textTransform: 'uppercase' }}>
        Stand by
      </h2>
      <p className="hint">{text}<span className="blink-dots" /></p>
    </div>
  );
}

// Hider picks a station, then an exact spot within the zone
function HideSetup({ network, act, theme, setTheme }) {
  const [stationId, setStationId] = useState(null);
  const [pin, setPin] = useState(null);
  const station = stationId && network ? network.stations[stationId] : null;

  return (
    <div className="main">
      <div className="map-wrap">
        <div className="mode-banner">
          {!stationId ? 'Step 1 · Click a station to hide near' : `Step 2 · Click your exact hiding spot near ${station.name}`}
        </div>
        <button
          className="map-base-toggle"
          onClick={() => setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'satellite' : 'light')}
          title="Light / dark / satellite"
        >
          {theme === 'light' ? '☾ Night' : theme === 'dark' ? '🛰 Satellite' : '☀ Day'}
        </button>
        <MapView
          key={network?.id}
          network={network}
          theme={theme}
          clickMode={!stationId ? 'station' : 'point'}
          onStationClick={(id) => { setStationId(id); setPin(null); }}
          onMapClick={(lat, lng) => setPin({ lat, lng })}
          zone={station ? { lat: station.lat, lng: station.lng, radius: 500 } : null}
          possibleZones={network && { stations: Object.values(network.stations), radius: 500 }}
          pin={pin}
        />
        {stationId && (
          <div className="confirm-bar">
            <span>{pin ? 'Spot picked.' : `Zone: 500m around ${station.name}.`}</span>
            {pin && (
              <a href={streetViewUrl(pin.lat, pin.lng)} target="_blank" rel="noreferrer">
                Open Street View ↗
              </a>
            )}
            <button className="small ghost" onClick={() => { setStationId(null); setPin(null); }}>
              Change station
            </button>
            <button
              className="small" disabled={!pin}
              onClick={async () => {
                const r = await act('placeHider', { stationId, lat: pin.lat, lng: pin.lng });
                if (r?.error) setPin(null);
              }}
            >
              Lock it in
            </button>
          </div>
        )}
      </div>
      <div className="side">
        <div className="panel-section">
          <h3>How to hide</h3>
          <p className="hint">
            Pick any station, then click your exact hiding spot within the 500m
            zone. Open Street View to scope it out — that's your view of the
            world while the seekers hunt. Once you lock in, the clock starts.
          </p>
        </div>
      </div>
    </div>
  );
}

// Shrink a screenshot to a reasonably-sized JPEG data URL
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, 1200 / img.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.75));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read image')); };
    img.src = url;
  });
}

// The hider's in-app camera: an interactive Street View locked to their hiding
// spot. They aim it to match the request, then "Take the photo" captures that
// exact angle server-side (Street View Static) — no leaving the game, no upload.
function HiderCamera({ embedKey, center, instructions, onCapture, onCancel, onUploadFile }) {
  const elRef = useRef(null);
  const panoRef = useRef(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.gm_authFailure = () => { if (!cancelled) setError(true); };
    loadGoogleMaps(embedKey).then((maps) => {
      if (cancelled || !elRef.current) return;
      panoRef.current = new maps.StreetViewPanorama(elRef.current, {
        position: { lat: center.lat, lng: center.lng },
        pov: { heading: 0, pitch: 0 }, zoom: 1,
        addressControl: false, fullscreenControl: false, motionTracking: false,
        enableCloseButton: false, clickToGo: false, linksControl: false, showRoadLabels: false,
      });
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [embedKey, center.lat, center.lng]);

  const take = async () => {
    const pano = panoRef.current;
    if (!pano) return;
    const pov = pano.getPov() || { heading: 0, pitch: 0 };
    const zoom = pano.getZoom?.() ?? 1;
    const fov = Math.max(20, Math.min(120, 180 / Math.pow(2, zoom))); // SV zoom → field of view
    setBusy(true);
    const r = await onCapture({ heading: pov.heading, pitch: pov.pitch, fov });
    setBusy(false);
    if (r?.ok) onCancel();
  };

  if (error) {
    return (
      <div className="sv-overlay">
        <div className="sv-frame">
          <div className="sv-bar">
            <span>In-app camera needs the Maps JavaScript API on your key — upload a screenshot instead.</span>
            <button className="small" onClick={onCancel}>Close ✕</button>
          </div>
          <div className="sv-fallback">
            <a className="upload-btn" href={streetViewUrl(center.lat, center.lng)} target="_blank" rel="noreferrer">Open Street View ↗</a>
            <label className="upload-btn">Upload screenshot
              <input type="file" accept="image/*" hidden onChange={(e) => { onUploadFile(e.target.files[0]); e.target.value = ''; onCancel(); }} /></label>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="sv-overlay">
      <div className="sv-frame">
        <div className="sv-bar">
          <span>📷 {instructions || 'Aim the view, then take the photo'}</span>
          <div className="sv-actions">
            <button className="small" disabled={busy} onClick={take}>{busy ? 'Sending…' : '📸 Take the photo'}</button>
            <button className="small ghost" onClick={onCancel}>Cancel</button>
          </div>
        </div>
        <div className="sv-body">
          <div className="sv-pano-wrap">
            <div ref={elRef} className="sv-pano" />
            <div className="sv-warning" style={{ background: 'rgba(11,13,17,.72)' }}>Drag to aim · scroll to zoom · the seeker gets exactly this view</div>
          </div>
        </div>
      </div>
    </div>
  );
}

// Expert Mode: the cursed seeker looks around Street View for the thing the
// Phantom named, then submits the view for the AI to judge. Unlike the hider's
// camera, this one lets you walk (clickToGo) to go find it.
function CurseCamera({ embedKey, start, curse, onSubmit, onGiveUp, onClose }) {
  const elRef = useRef(null);
  const panoRef = useRef(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { ok, text }

  useEffect(() => {
    let cancelled = false;
    window.gm_authFailure = () => { if (!cancelled) setError(true); };
    loadGoogleMaps(embedKey).then((maps) => {
      if (cancelled || !elRef.current) return;
      panoRef.current = new maps.StreetViewPanorama(elRef.current, {
        position: { lat: start.lat, lng: start.lng },
        pov: { heading: 0, pitch: 0 }, zoom: 1,
        addressControl: false, fullscreenControl: false, motionTracking: false,
        enableCloseButton: false, clickToGo: true, linksControl: true, showRoadLabels: true,
      });
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [embedKey, start.lat, start.lng]);

  const submit = async () => {
    const pano = panoRef.current;
    if (!pano) return;
    const pos = pano.getPosition?.();
    const lat = pos?.lat?.() ?? start.lat;
    const lng = pos?.lng?.() ?? start.lng;
    const pov = pano.getPov() || { heading: 0, pitch: 0 };
    const zoom = pano.getZoom?.() ?? 1;
    const fov = Math.max(20, Math.min(120, 180 / Math.pow(2, zoom)));
    setBusy(true); setMsg(null);
    const r = await onSubmit({ lat, lng, heading: pov.heading, pitch: pov.pitch, fov });
    setBusy(false);
    if (!r || r.error) { setMsg({ ok: false, text: r?.error || 'Check failed — try again.' }); return; }
    if (r.pass) { setMsg({ ok: true, text: `Found it! ${r.reason || ''}`.trim() }); setTimeout(onClose, 1300); }
    else setMsg({ ok: false, text: r.reason ? `Not spotted — ${r.reason}` : 'Not spotted — keep looking.' });
  };

  if (error) {
    return (
      <div className="sv-overlay">
        <div className="sv-frame">
          <div className="sv-bar">
            <span>The in-app view needs the Maps JavaScript API on your key.</span>
            <div className="sv-actions">
              <button className="small ghost" onClick={onGiveUp}>Give up (+15 min)</button>
              <button className="small" onClick={onClose}>Close</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="sv-overlay">
      <div className="sv-frame">
        <div className="sv-bar">
          <span>⚡ {curse.find}</span>
          <div className="sv-actions">
            <button className="small" disabled={busy} onClick={submit}>{busy ? 'Checking…' : '📸 Submit this view'}</button>
            <button className="small ghost" disabled={busy} onClick={onGiveUp}>Give up (+15 min)</button>
            <button className="small ghost" onClick={onClose}>Close</button>
          </div>
        </div>
        <div className="sv-body">
          <div className="sv-pano-wrap">
            <div ref={elRef} className="sv-pano" />
            {msg
              ? <div className="sv-warning" style={{ background: msg.ok ? 'rgba(22,120,60,.88)' : 'rgba(150,40,40,.88)' }}>{msg.text}</div>
              : <div className="sv-warning" style={{ background: 'rgba(11,13,17,.72)' }}>Walk and look around to find it · aim · submit</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

// Expert Mode (multiplayer): the human hider's deck — keep cards from each
// draw, then play curses on the seekers.
function HiderDeck({ state, act }) {
  const pd = state.pendingDraw;
  const hand = state.hiderHand || [];
  const activeCurse = state.activeCurse;
  const [sel, setSel] = useState([]);
  const drawKey = pd ? pd.cards.map((c) => c.id).join(',') : '';
  useEffect(() => { setSel([]); }, [drawKey]);

  const keepN = pd?.keep || 1;
  const toggle = (i) => setSel((s) => (s.includes(i) ? s.filter((x) => x !== i) : s.length < keepN ? [...s, i] : s));
  const label = (c) => c.name;
  const sub = (c) => c.find || c.text;
  const tierClass = (c) => (c.kind === 'constraint' ? 'con' : c.tier || 'x');

  return (
    <div className="hider-deck">
      <div className="deck-head">⚡ Your curse deck</div>
      {pd ? (
        <div className="deck-draw">
          <div className="deck-draw-label">You drew {pd.cards.length} — keep {keepN}:</div>
          <div className="deck-cards">
            {pd.cards.map((c, i) => (
              <button key={i} className={`deck-card tier-${tierClass(c)} ${sel.includes(i) ? 'sel' : ''}`} onClick={() => toggle(i)}>
                <b>{label(c)}</b><span>{sub(c)}</span>
              </button>
            ))}
          </div>
          <button className="small" disabled={sel.length === 0} onClick={() => act('curseKeep', { keep: sel })}>
            Keep {sel.length}/{keepN}
          </button>
        </div>
      ) : (
        <div className="deck-hand">
          <div className="deck-hand-label">Hand · {hand.length}</div>
          {hand.length === 0 && <p className="hint" style={{ margin: 0 }}>Seekers' questions deal you cards — keep the mean ones, then play them here.</p>}
          {hand.map((c, i) => (
            <div key={i} className={`deck-card hand tier-${tierClass(c)}`}>
              <div className="dc-text"><b>{label(c)}</b><span>{sub(c)}</span></div>
              <button className="small" disabled={(c.kind === 'scavenger' || c.kind === 'constraint') && !!activeCurse} onClick={() => act('playCurse', { handIndex: i })}>Play</button>
            </div>
          ))}
          {activeCurse && <div className="deck-active">⚡ On the seekers now: {activeCurse.name}</div>}
        </div>
      )}
    </div>
  );
}

// Main game: seekers move/ask/guess; hider watches the hunt
function GameBoard({ state, network, act, flash, theme, embedKey, onEnterImmersive }) {
  const isSeeker = state.you.role === 'seeker';
  const seeking = state.phase === 'seeking';
  const ended = state.phase === 'ended';
  const [mode, setMode] = useState('move'); // 'move' | 'walk' | 'guess'
  const [pendingMove, setPendingMove] = useState(null);
  const [pendingWalk, setPendingWalk] = useState(null);
  const [pendingGuess, setPendingGuess] = useState(null);
  const [preview, setPreview] = useState(null); // hover graphic for the map
  const [lightbox, setLightbox] = useState(null); // expanded feed photo
  const [svOpen, setSvOpen] = useState(false); // in-app Street View overlay
  const [cameraOpen, setCameraOpen] = useState(false); // hider's in-app photo camera
  const [menuDismissed, setMenuDismissed] = useState(false); // end-game menu
  const feedRef = useRef(null);
  const hoverProps = (p) => ({ onMouseEnter: () => setPreview(p), onMouseLeave: () => setPreview(null) });
  // clear preview when asking: a button disabled mid-hover never fires mouseleave
  const askQ = (type, params) => { setPreview(null); act('ask', { type, params }); };

  // drop any stale UI state when the game ends
  useEffect(() => {
    if (ended) { setPreview(null); setPendingMove(null); setPendingWalk(null); setPendingGuess(null); setSvOpen(false); }
  }, [ended]);

  // newest log entries render at the top
  useEffect(() => {
    feedRef.current?.scrollTo(0, 0);
  }, [state.feed.length, state.pendingPhoto]);

  // Hider can answer a photo request by pasting a screenshot (⌘V)
  const isHiderWithRequest = state.you.role === 'hider' && state.pendingPhoto;
  useEffect(() => {
    if (!isHiderWithRequest) return;
    const onPaste = async (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (!item) return;
      const img = await compressImage(item.getAsFile());
      act('photoReply', { img });
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isHiderWithRequest]);

  const sendPhotoFile = async (file) => {
    if (!file) return;
    try {
      const img = await compressImage(file);
      act('photoReply', { img });
    } catch {
      flash('Could not read that image');
    }
  };

  const guesses = state.feed.filter((f) => f.kind === 'guess' && f.lat);
  // answered radar questions stay visible on the map
  const radarHistory = state.feed
    .filter((f) => f.type === 'radar' && f.center)
    .map((f) => ({ center: f.center, radiusKm: f.radiusKm, yes: f.answer.startsWith('YES') }));
  // grey out everywhere the hider cannot be
  const possibleZones = useMemo(
    () => network && {
      stations: possibleStations(network, state.feed, state.rules.HIDE_ZONE_METERS),
      radius: state.rules.HIDE_ZONE_METERS,
      constraints: geoConstraints(state.feed, network),
    },
    [network, state.feed.length]
  );
  const canClick = isSeeker && seeking;
  const moveMins = pendingMove ? state.travelTimes?.[pendingMove] : null;
  const walkMeters = pendingWalk ? metersBetween(state.seekerPos, pendingWalk) : 0;
  const walkMins = Math.max(1, Math.ceil((walkMeters / 1000) * state.rules.WALK_PACE_MIN_PER_KM));
  const BANNERS = {
    move: 'Click a station to ride there',
    walk: `Walk mode · click within ${state.rules.MAX_WALK_METERS}m of where you stand`,
    guess: `Guess mode · pin must be within ${state.rules.GUESS_RANGE_METERS}m of you (15m of the hider wins)`,
  };

  return (
    <div className="main">
      <div className="map-wrap">
        {canClick && <div className="mode-banner">{BANNERS[mode]}</div>}
        {ended && menuDismissed && (
          <div className="end-banner" style={{ cursor: 'pointer' }} onClick={() => setMenuDismissed(false)}>
            <h2>Hider found!</h2>
            <p>Survived {state.clock} game-minutes · click for menu</p>
          </div>
        )}
        <MapView
          key={network?.id}
          network={network}
          theme={theme}
          seekerStation={state.seekerStation}
          seekerPos={state.seekerPos}
          walkPos={state.walkPos}
          thermoStart={state.thermoStart}
          guessRange={canClick && mode === 'guess'
            ? { lat: state.seekerPos.lat, lng: state.seekerPos.lng, radius: state.rules.GUESS_RANGE_METERS }
            : null}
          preview={preview}
          radarHistory={radarHistory}
          possibleZones={possibleZones}
          travelTimes={state.travelTimes}
          hider={state.hider ? { lat: state.hider.lat, lng: state.hider.lng } : null}
          guesses={guesses}
          pin={pendingGuess || pendingWalk}
          clickMode={canClick ? (mode === 'move' ? 'station' : 'point') : null}
          onStationClick={(id) => setPendingMove(id)}
          onMapClick={(lat, lng) => (mode === 'walk' ? setPendingWalk({ lat, lng }) : setPendingGuess({ lat, lng }))}
        />
        {pendingMove && mode === 'move' && canClick && (
          <div className="confirm-bar">
            <span>Ride to <b>{network.stations[pendingMove].name}</b> · {moveMins} min</span>
            <button className="small ghost" onClick={() => setPendingMove(null)}>Cancel</button>
            <button className="small" onClick={async () => { await act('move', { stationId: pendingMove }); setPendingMove(null); }}>
              Ride
            </button>
          </div>
        )}
        {pendingWalk && mode === 'walk' && canClick && (
          <div className="confirm-bar">
            <span>Walk <b>{Math.round(walkMeters)}m</b> · ~{walkMins} min</span>
            <button className="small ghost" onClick={() => setPendingWalk(null)}>Cancel</button>
            <button className="small" disabled={walkMeters > state.rules.MAX_WALK_METERS}
              onClick={async () => { await act('walk', pendingWalk); setPendingWalk(null); }}>
              {walkMeters > state.rules.MAX_WALK_METERS ? 'Too far' : 'Walk'}
            </button>
          </div>
        )}
        {pendingGuess && mode === 'guess' && canClick && (
          <div className="confirm-bar">
            <span>Drop the pin here?</span>
            <a href={streetViewUrl(pendingGuess.lat, pendingGuess.lng)} target="_blank" rel="noreferrer">
              Check Street View ↗
            </a>
            <button className="small ghost" onClick={() => setPendingGuess(null)}>Cancel</button>
            <button className="small" onClick={async () => { await act('guess', pendingGuess); setPendingGuess(null); }}>
              Final answer
            </button>
          </div>
        )}
      </div>

      <div className="side">
        {isSeeker && seeking && (
          <>
            {onEnterImmersive && (
              <div className="panel-section">
                <button style={{ width: '100%' }} onClick={onEnterImmersive}>
                  Enter Street View mode
                </button>
                <p className="hint" style={{ marginTop: 6 }}>Stand in the city and travel by facing each station.</p>
              </div>
            )}
            <div className="panel-section">
              <div className="row">
                <button className={mode === 'move' ? '' : 'ghost'}
                  onClick={() => { setMode('move'); setPendingGuess(null); setPendingWalk(null); }}>
                  Ride
                </button>
                <button className={mode === 'walk' ? '' : 'ghost'}
                  onClick={() => { setMode('walk'); setPendingMove(null); setPendingGuess(null); }}>
                  Walk
                </button>
                <button className={mode === 'guess' ? '' : 'ghost'}
                  onClick={() => { setMode('guess'); setPendingMove(null); setPendingWalk(null); }}>
                  Pin
                </button>
              </div>
              <p className="hint" style={{ marginTop: 8 }}>
                You must walk to the hider: pins only drop within {state.rules.GUESS_RANGE_METERS}m of where
                you stand. Wrong pins cost +{state.rules.WRONG_GUESS_PENALTY_MINS} min; within {state.rules.WIN_RADIUS_METERS}m
                of the hider wins. Greyed-out map areas can't contain the hider.
              </p>
            </div>
            <div className="panel-section">
              <h3>Ask the hider</h3>
              <div className="qgrid">
                {RADAR_OPTIONS.map((o) => (
                  <button key={o.km} className="qbtn" disabled={state.coins < o.cost}
                    {...hoverProps({ type: 'radar', radiusKm: o.km })}
                    onClick={() => askQ('radar', { radiusKm: o.km })}>
                    Radar {o.km}km <span className="cost">{o.cost}¢</span>
                  </button>
                ))}
                {state.thermoStart ? (
                  <button className="qbtn" disabled={state.coins < 3} {...hoverProps({ type: 'thermo' })}
                    onClick={() => askQ('thermometer', { action: 'end' })}>
                    Read thermometer <span className="cost">3¢</span>
                  </button>
                ) : (
                  <button className="qbtn" {...hoverProps({ type: 'thermo' })}
                    onClick={() => askQ('thermometer', { action: 'start' })}>
                    Start thermometer <span className="cost">free</span>
                  </button>
                )}
                <button className="qbtn" disabled={state.coins < 3} {...hoverProps({ type: 'lines' })}
                  onClick={() => askQ('sameLine')}>
                  Line check <span className="cost">3¢</span>
                </button>
                <button className="qbtn" disabled={state.coins < 5} {...hoverProps({ type: 'compass', axis: 'ns' })}
                  onClick={() => askQ('compass', { axis: 'ns' })}>
                  Compass N/S <span className="cost">5¢</span>
                </button>
                <button className="qbtn" disabled={state.coins < 5} {...hoverProps({ type: 'compass', axis: 'ew' })}
                  onClick={() => askQ('compass', { axis: 'ew' })}>
                  Compass E/W <span className="cost">5¢</span>
                </button>
              </div>
              <p className="hint" style={{ marginTop: 8 }}>Longer rides earn more coins; walking earns +{state.rules.COINS_PER_WALK}.</p>
            </div>
            {network?.matchCategories?.length > 0 && (
              <div className="panel-section">
                <h3>Matching</h3>
                <div className="qgrid">
                  {network.matchCategories.map((c) => (
                    <button key={c.id} className="qbtn" disabled={state.coins < c.cost}
                      {...hoverProps({ type: 'match', category: c.id, region: !!c.region })}
                      onClick={() => askQ('matching', { category: c.id })}>
                      {c.region ? `Same ${c.label}?` : `Nearest ${c.label}?`} <span className="cost">{c.cost}¢</span>
                    </button>
                  ))}
                </div>
                <p className="hint" style={{ marginTop: 8 }}>
                  Same borough / nearest landmark as the hider? — narrows the map to one region.
                </p>
              </div>
            )}
            <div className="panel-section">
              <h3>Endgame</h3>
              <div className="qgrid">
                {ENDGAME_RADAR.map((o) => (
                  <button key={o.km} className="qbtn" disabled={state.coins < o.cost}
                    {...hoverProps({ type: 'radar', radiusKm: o.km })}
                    onClick={() => askQ('radar', { radiusKm: o.km })}>
                    Radar {o.label} <span className="cost">{o.cost}¢</span>
                  </button>
                ))}
                <button className="qbtn" disabled={state.coins < 4}
                  {...hoverProps({ type: 'station' })}
                  onClick={() => askQ('rightStation')}>
                  Right station? <span className="cost">4¢</span>
                </button>
                {(!state.solo || state.photoAvailable) &&
                  Object.entries(network?.photoKinds || {}).map(([kind, def]) => (
                    <button key={kind} className="qbtn"
                      disabled={state.coins < def.cost || (!state.solo && !!state.pendingPhoto)}
                      onClick={() => askQ('photo', { kind })}>
                      📷 {def.label} <span className="cost">{def.cost}¢</span>
                    </button>
                  ))}
              </div>
              <p className="hint" style={{ marginTop: 8 }}>
                {state.solo
                  ? state.photoAvailable
                    ? 'The Phantom answers each request with a real Street View photo of its spot, aimed to match. Buy as many angles as your coins allow.'
                    : 'No photos in solo mode until a Street View key is set on the server.'
                  : state.pendingPhoto
                    ? 'Waiting for the hider to deliver your photo…'
                    : 'Photos come from the hider’s actual Street View.'}
              </p>
            </div>
            {state.stationConfirmed && (
              <div className="panel-section photo-request">
                <h3>🛰 You found the station</h3>
                <p className="hint">
                  Right station confirmed. Explore Street View around you to pin the exact spot.
                </p>
                {embedKey ? (
                  <button className="small" onClick={() => setSvOpen(true)}>Explore Street View</button>
                ) : (
                  <a className="upload-btn" href={streetViewUrl(state.seekerPos.lat, state.seekerPos.lng)}
                    target="_blank" rel="noreferrer">Open Street View ↗</a>
                )}
              </div>
            )}
          </>
        )}
        {!isSeeker && seeking && (
          <>
            <div className="panel-section">
              <h3>You are hidden</h3>
              <p className="hint">
                Watch the seekers close in. Their questions are answered
                automatically from your true location — no fibbing possible.{' '}
                <a href={streetViewUrl(state.hider.lat, state.hider.lng)} target="_blank" rel="noreferrer">
                  Reopen your Street View ↗
                </a>
              </p>
            </div>
            {state.pendingPhoto && (
              <div className="panel-section photo-request">
                <h3>📷 Photo requested!</h3>
                <p className="hint">{network?.photoKinds?.[state.pendingPhoto.kind]?.instructions}</p>
                <button className="upload-btn" style={{ marginTop: 8 }} onClick={() => setCameraOpen(true)}>
                  📸 Take the photo in-app
                </button>
                <p className="hint" style={{ marginTop: 6 }}>
                  Opens your Street View right here — aim it and tap once. No screenshots.
                </p>
                <details style={{ marginTop: 6 }}>
                  <summary className="hint" style={{ cursor: 'pointer' }}>Upload a screenshot instead</summary>
                  <label className="upload-btn" style={{ marginTop: 6 }}>
                    Upload screenshot
                    <input type="file" accept="image/*" hidden
                      onChange={(e) => { sendPhotoFile(e.target.files[0]); e.target.value = ''; }} />
                  </label>
                  <p className="hint" style={{ marginTop: 6 }}>
                    …or paste it here (⌘V), or{' '}
                    <a href={streetViewUrl(state.hider.lat, state.hider.lng)} target="_blank" rel="noreferrer">open Street View ↗</a>.
                  </p>
                </details>
              </div>
            )}
          </>
        )}
        <div className="panel-section" style={{ borderBottom: 'none', paddingBottom: 4 }}>
          <h3>Transit log</h3>
        </div>
        <div className="feed" ref={feedRef}>
          {[...state.feed].reverse().map((f, i) => (
            <div className={`feed-item ${f.kind}`} key={state.feed.length - i}
              {...(f.type === 'radar' && f.center
                ? hoverProps({ type: 'radarResult', center: f.center, radiusKm: f.radiusKm, yes: f.answer.startsWith('YES') })
                : f.type === 'matching'
                ? hoverProps({ type: 'matchResult', category: f.category, poiId: f.poiId, yes: f.answer.startsWith('YES'), region: f.region })
                : {})}>
              <span className="t">T+{f.clock} min</span>
              {f.kind === 'question' ? (
                <>{f.label} — <span className="ans">{f.answer}</span></>
              ) : (
                f.text
              )}
              {f.img && <img className="feed-img" src={f.img} alt={f.label} onClick={() => setLightbox(f.img)} />}
            </div>
          ))}
        </div>
      </div>
      {ended && !menuDismissed && (
        <EndMenu state={state} onSeeMap={() => setMenuDismissed(true)} />
      )}
      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)}>
          <div className="lightbox-split" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox} alt="expanded photo" />
            <div className="lightbox-map">
              <div className="lightbox-map-label">Area still in play</div>
              <MiniMap network={network} feed={state.feed} zoneR={state.rules.HIDE_ZONE_METERS}
                seekerPos={state.seekerPos} theme={theme} />
            </div>
          </div>
        </div>
      )}
      {svOpen && embedKey && (
        <StreetViewPanel
          embedKey={embedKey}
          center={state.seekerPos}
          photo={[...state.feed].reverse().find((f) => f.img)?.img || null}
          network={network}
          feed={state.feed}
          zoneR={state.rules.HIDE_ZONE_METERS}
          onClose={() => setSvOpen(false)}
          onGuess={async (p) => { const r = await act('walk', p); if (!r?.error) act('guess', p); }}
          onDone={async (p) => { await act('walk', p); setSvOpen(false); }}
        />
      )}
      {cameraOpen && embedKey && state.hider && state.pendingPhoto && (
        <HiderCamera
          embedKey={embedKey}
          center={{ lat: state.hider.lat, lng: state.hider.lng }}
          instructions={network?.photoKinds?.[state.pendingPhoto.kind]?.instructions}
          onCapture={(pov) => act('photoCapture', pov)}
          onUploadFile={sendPhotoFile}
          onCancel={() => setCameraOpen(false)}
        />
      )}
    </div>
  );
}

// End-of-game summary + menu
function EndMenu({ state, onSeeMap }) {
  const questions = state.feed.filter((f) => f.kind === 'question').length;
  const wrongPins = state.feed.filter((f) => f.kind === 'guess' && f.hit === false).length;
  const rides = state.feed.filter((f) => f.kind === 'move').length;
  return (
    <div className="end-menu-overlay">
      <div className="end-menu">
        <h2>Hider Found</h2>
        <p className="tag">The seekers closed in.</p>
        <div className="summary">
          <div><b>{state.clock}</b><span>game-minutes survived</span></div>
          <div><b>{questions}</b><span>questions asked</span></div>
          <div><b>{rides}</b><span>rides taken</span></div>
          <div><b>{wrongPins}</b><span>wrong pins</span></div>
        </div>
        <button style={{ width: '100%' }} onClick={() => window.location.reload()}>
          Play again
        </button>
        <button className="ghost" style={{ width: '100%', marginTop: 10 }} onClick={onSeeMap}>
          See where the hider was
        </button>
      </div>
    </div>
  );
}
