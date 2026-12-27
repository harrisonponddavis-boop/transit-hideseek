const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const { getCity, listCities, buildCustomCity } = require('./stations');
const {
  createGame, setOptions, setHider, move, walk, ask, guess, photoReply, capturePhoto, viewFor, PHOTO_KINDS,
  board, disembark,
  createSoloGame, placeSoloHider, placeTutorialHider, soloPhoto, matchCategoriesFor, earnStudy,
  maybePlayCurse, curseProof, giveUpCurse,
  dealDraw, keepDrawn, playHandCard,
} = require('./game');
const db = require('./db');
const auth = require('./auth');

const STREET_VIEW_KEY = process.env.GOOGLE_MAPS_KEY || '';
// Separate browser key for the in-app Street View iframe (Maps Embed API).
// Safe to expose to clients; restrict it to your domain in Google Cloud.
const EMBED_KEY = process.env.GOOGLE_MAPS_BROWSER_KEY || '';
// Anthropic key for Expert Mode's AI curse-checker (vision). Optional: the
// feature degrades gracefully without it, like the others.
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';

const app = express();
const server = http.createServer(app);
// maxHttpBufferSize raised so photo screenshots (data URLs) fit in one event
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 2e6 });

// GAME_PORT (not PORT) so dev-harness PORT injection can't collide with vite
const PORT = process.env.GAME_PORT || process.env.PORT || 3001;

app.use(express.json({ limit: '256kb' }));
const tts = require('./tts');

// Serve the built client in production
const dist = path.join(__dirname, '..', 'client', 'dist');
app.use(express.static(dist));
// Client config (no secrets beyond the browser-safe embed key)
app.get('/config', (_req, res) => res.json({ embedKey: EMBED_KEY, accounts: db.enabled, voices: tts.enabled, ai: !!ANTHROPIC_KEY }));
// Expert Mode scavenger-curse catalog (for the Map Maker curse picker).
const curses = require('./curses');
app.get('/curses', (_req, res) => res.json({
  scavenger: curses.SCAVENGER.map((c) => ({ id: c.id, name: c.name, tier: c.tier, find: c.find })),
}));
tts.mount(app);

// ---- Accounts (username + password) ------------------------------------
// All routes degrade gracefully when the database is disabled.
function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const payload = auth.verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Please sign in again' });
  req.uid = payload.uid;
  req.username = payload.username;
  next();
}

// wrap async handlers so a thrown error becomes a clean JSON message
const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(`[api] ${req.method} ${req.path}:`, e.message);
  res.status(500).json({ error: 'Something went wrong — try again in a moment' });
});

app.post('/auth/register', h(async (req, res) => {
  const { username, password } = req.body || {};
  res.json(await auth.register(username, password));
}));
app.post('/auth/login', h(async (req, res) => {
  const { username, password } = req.body || {};
  res.json(await auth.login(username, password));
}));
app.get('/me/data', requireAuth, h(async (req, res) => {
  res.json(await auth.getData(req.uid));
}));
app.put('/me/data', requireAuth, h(async (req, res) => {
  res.json(await auth.saveData(req.uid, req.body || {}));
}));
app.post('/me/game', requireAuth, h(async (req, res) => {
  res.json(await auth.recordGame(req.uid, req.body || {}));
}));
app.post('/me/score', requireAuth, h(async (req, res) => {
  const { city, mins } = req.body || {};
  res.json(await auth.recordScore(req.uid, req.username, city, mins));
}));
app.get('/leaderboard/:city', h(async (req, res) => {
  if (!db.enabled) return res.json({ scores: [] });
  res.json({ scores: await auth.topScores(req.params.city, 20) });
}));

// Overpass proxy for the Map Maker's "Suggest lines" (real OSM transit).
// The public instances block browser CORS and 406 requests with no User-Agent,
// so we fetch server-side and fall across mirrors until one answers.
const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
];
app.post('/osm/overpass', h(async (req, res) => {
  const q = String((req.body || {}).q || '');
  if (!q.startsWith('[out:json]') || q.length > 4000) return res.status(400).json({ error: 'bad query' });
  for (const url of OVERPASS_MIRRORS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'transit-hideseek/1.0 (hobby game; map maker suggest-lines)',
        },
        body: 'data=' + encodeURIComponent(q),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const txt = await r.text();
      let json; try { json = JSON.parse(txt); } catch { continue; }
      return res.json(json);
    } catch { /* network/timeout/abort — try the next mirror */ }
  }
  res.status(503).json({ error: 'OpenStreetMap is busy' });
}));

// Player-made maps
app.get('/me/maps', requireAuth, h(async (req, res) => {
  res.json({ maps: await auth.listMyMaps(req.uid) });
}));
app.post('/me/maps', requireAuth, h(async (req, res) => {
  const { name, def, id } = req.body || {};
  res.json(await auth.saveMap(req.uid, name, def, id));
}));
app.delete('/me/maps/:id', requireAuth, h(async (req, res) => {
  res.json(await auth.deleteMap(req.uid, req.params.id));
}));
// Publish / unpublish one of your maps to the community gallery.
app.post('/me/maps/:id/public', requireAuth, h(async (req, res) => {
  res.json(await auth.setMapPublic(req.uid, req.params.id, !!(req.body || {}).public));
}));

// The public community gallery (no sign-in needed to browse or play).
app.get('/maps/public', h(async (_req, res) => {
  if (!db.enabled) return res.json({ maps: [] });
  res.json({ maps: await auth.listPublicMaps() });
}));
app.get('/maps/public/:id', h(async (req, res) => {
  if (!db.enabled) return res.status(404).json({ error: 'Not found' });
  const m = await auth.getPublicMap(req.params.id);
  if (!m) return res.status(404).json({ error: 'That shared map was not found — it may have been unpublished' });
  res.json(m);
}));

// City list for the picker, and per-city network for the map
app.get('/cities', (_req, res) => res.json(listCities()));
// The client "network" shape for a built city (real or custom).
function networkOf(c) {
  return {
    id: c.id, name: c.name, center: c.center, zoom: c.zoom, vehicle: c.vehicle,
    startStation: c.startStation, stations: c.stations, lines: c.lines,
    pois: c.pois || [], matchCategories: matchCategoriesFor(c),
    photoKinds: PHOTO_KINDS,
  };
}
app.get('/network/:cityId', (req, res) => {
  res.json(networkOf(getCity(req.params.cityId)));
});
// A room's network by code — the only way joiners of a custom game can load
// its map (its city isn't in the public city list).
app.get('/room/:code/network', (req, res) => {
  const g = games.get(String(req.params.code || '').toUpperCase());
  if (!g) return res.status(404).json({ error: 'Room not found' });
  res.json(networkOf(g.customCity || getCity(g.cityId)));
});

const games = new Map(); // code -> game
const socketsByPlayer = new Map(); // playerId -> socket
const MAX_ROOMS = 200;
// Sent when a client acts on a room the server no longer has — almost always
// because a free-tier restart wiped in-memory state while the tab stayed open.
const GONE = { error: 'This game is no longer on the server (it may have restarted). Starting you fresh…', gone: true };

function broadcast(game) {
  game.lastActivity = Date.now();
  for (const p of game.players) {
    const sock = socketsByPlayer.get(p.id);
    if (sock) sock.emit('state', viewFor(game, p.id));
  }
}

// Public-server hygiene: sweep rooms that are finished, abandoned, or ancient
setInterval(() => {
  const now = Date.now();
  for (const [code, g] of games) {
    const idle = now - (g.lastActivity || 0);
    const anyoneConnected = g.players.some((p) => socketsByPlayer.has(p.id));
    if (
      (g.phase === 'ended' && idle > 60 * 60e3) || // done for an hour
      (!anyoneConnected && idle > 15 * 60e3) ||    // everyone gone 15 min
      idle > 24 * 60 * 60e3                        // day-old no matter what
    ) {
      games.delete(code);
    }
  }
}, 60e3);

io.on('connection', (socket) => {
  let playerId = null;
  let gameCode = null;

  const game = () => games.get(gameCode);

  socket.on('create', ({ name, cityId, map, expert, curseIds }, cb) => {
    if (games.size >= MAX_ROOMS) return cb({ error: 'Server is full — try again in a bit' });
    playerId = socket.id;
    socketsByPlayer.set(playerId, socket);
    let customCity = null;
    if (map) {
      try { customCity = buildCustomCity(map); }
      catch (e) { return cb({ error: `Map problem: ${e.message}` }); }
    }
    const g = createGame(playerId, (name || 'Host').slice(0, 20), customCity ? 'custom' : cityId, customCity);
    // Expert Mode: the hider draws & plays a deck of curses on the seekers.
    if (expert) {
      g.expert = true;
      g.curseIds = Array.isArray(curseIds) ? curseIds : (map && Array.isArray(map.curses) ? map.curses : null);
      g.hiderHand = []; g.pendingDraw = null; g.activeCurse = null;
    }
    games.set(g.code, g);
    gameCode = g.code;
    cb({ ok: true, code: g.code });
    broadcast(g);
  });

  socket.on('createSolo', async ({ name, cityId, study, bonusCoins, tutorial, map, expert, curseIds }, cb) => {
    if (games.size >= MAX_ROOMS) return cb({ error: 'Server is full — try again in a bit' });
    playerId = socket.id;
    socketsByPlayer.set(playerId, socket);
    let customCity = null;
    if (map) {
      try { customCity = buildCustomCity(map); }
      catch (e) { return cb({ error: `Map problem: ${e.message}` }); }
    }
    // Expert Mode needs the AI checker for scavenger curses; a custom map can
    // carry its own allowed-curse list.
    const useExpert = !!expert && !tutorial;
    const scavIds = Array.isArray(curseIds) ? curseIds : (map && Array.isArray(map.curses) ? map.curses : null);
    const g = createSoloGame(
      playerId, (name || 'Seeker').slice(0, 20), !!STREET_VIEW_KEY,
      customCity ? 'custom' : cityId, !!study, bonusCoins, customCity, useExpert, scavIds
    );
    games.set(g.code, g);
    gameCode = g.code;
    if (tutorial) placeTutorialHider(g);           // controlled, always-winnable first hunt
    else await placeSoloHider(g, STREET_VIEW_KEY);
    cb({ ok: true, code: g.code });
    broadcast(g);
  });

  socket.on('earnStudy', (_data, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers earn study coins' });
    const r = earnStudy(g);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('join', ({ code, name }, cb) => {
    const g = games.get((code || '').toUpperCase());
    if (!g) return cb({ error: 'Room not found' });
    if (g.phase !== 'lobby') return cb({ error: 'Game already started' });
    playerId = socket.id;
    socketsByPlayer.set(playerId, socket);
    gameCode = g.code;
    g.players.push({ id: playerId, name: (name || 'Player').slice(0, 20), role: 'seeker' });
    cb({ ok: true, code: g.code });
    broadcast(g);
  });

  socket.on('setRole', ({ role }, cb) => {
    const g = game();
    if (!g || g.phase !== 'lobby') return cb?.({ error: 'Not in a lobby' });
    if (role !== 'hider' && role !== 'seeker') return cb?.({ error: 'Bad role' });
    if (role === 'hider') {
      // only one hider at a time
      for (const p of g.players) if (p.role === 'hider') p.role = 'seeker';
    }
    const me = g.players.find((p) => p.id === playerId);
    if (me) me.role = role;
    cb?.({ ok: true });
    broadcast(g);
  });

  socket.on('setOptions', (opts, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (playerId !== g.hostId) return cb?.({ error: 'Only the host can change options' });
    const r = setOptions(g, opts || {});
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('start', (_data, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'lobby') return cb?.({ error: 'Game already started' });
    if (playerId !== g.hostId) return cb?.({ error: 'Only the host can start' });
    const hiders = g.players.filter((p) => p.role === 'hider');
    const seekers = g.players.filter((p) => p.role === 'seeker');
    if (hiders.length !== 1 || seekers.length < 1)
      return cb?.({ error: 'Need exactly 1 hider and at least 1 seeker' });
    g.phase = 'hiding';
    cb?.({ ok: true });
    broadcast(g);
  });

  socket.on('placeHider', ({ stationId, lat, lng }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'hiding') return cb?.({ error: 'Not in the hiding phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'hider') return cb?.({ error: 'Only the hider can hide' });
    const r = setHider(g, playerId, stationId, lat, lng);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('move', ({ stationId }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can move' });
    const r = move(g, stationId);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('board', ({ lineId }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can board' });
    const r = board(g, lineId);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('disembark', ({ stationId }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can get off' });
    const r = disembark(g, stationId);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('walk', ({ lat, lng }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can walk' });
    const r = walk(g, lat, lng);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('ask', async ({ type, params }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can ask' });
    // solo games: the AI hider answers photo requests itself (one per request)
    const r = g.solo && type === 'photo' ? await soloPhoto(g, STREET_VIEW_KEY, params?.kind) : ask(g, type, params);
    // Expert Mode: after a real question, the Phantom may play a curse — and
    // reliably does once the seekers have the zone locked (they're closing in).
    if (r.ok && g.expert && type !== 'photo') {
      if (g.solo) maybePlayCurse(g, !!g.stationConfirmed); // AI hider auto-plays
      else dealDraw(g, type);                              // human hider draws to hand
    }
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  // Expert multiplayer: the hider keeps cards from a draw, and plays them.
  socket.on('curseKeep', ({ keep }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'hider') return cb?.({ error: 'Only the hider manages the deck' });
    const r = keepDrawn(g, Array.isArray(keep) ? keep : []);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('playCurse', ({ handIndex }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'hider') return cb?.({ error: 'Only the hider plays cards' });
    const r = playHandCard(g, Number(handIndex));
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  // Expert Mode: seeker submits a Street View view as proof; the AI judges it.
  socket.on('curseProof', async ({ lat, lng, heading, pitch, fov }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers clear curses' });
    const r = await curseProof(g, STREET_VIEW_KEY, { lat, lng, heading, pitch, fov });
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('giveUpCurse', (_data, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers clear curses' });
    const r = giveUpCurse(g);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('photoReply', ({ img }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'hider') return cb?.({ error: 'Only the hider sends photos' });
    const r = photoReply(g, img);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  // Hider answers a photo request from the in-app Street View: the client sends
  // the angle it's aiming and we grab the Static image at the hider's spot.
  socket.on('photoCapture', async ({ heading, pitch, fov }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'hider') return cb?.({ error: 'Only the hider sends photos' });
    const r = await capturePhoto(g, STREET_VIEW_KEY, { heading, pitch, fov });
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('guess', ({ lat, lng }, cb) => {
    const g = game();
    if (!g) return cb?.(GONE);
    if (g.phase !== 'seeking') return cb?.({ error: 'The game is not in the seeking phase' });
    const me = g.players.find((p) => p.id === playerId);
    if (me?.role !== 'seeker') return cb?.({ error: 'Only seekers can guess' });
    const r = guess(g, lat, lng);
    cb?.(r);
    if (r.ok) broadcast(g);
  });

  socket.on('disconnect', () => {
    socketsByPlayer.delete(playerId);
    const g = game();
    if (!g) return;
    if (g.phase === 'lobby') {
      g.players = g.players.filter((p) => p.id !== playerId);
      if (g.players.length === 0) games.delete(g.code);
      else {
        if (g.hostId === playerId) g.hostId = g.players[0].id;
        broadcast(g);
      }
    }
    // mid-game disconnects keep the seat; rejoin support is a future feature
  });
});

server.listen(PORT, () => {
  console.log(`transit-hideseek server on :${PORT}`);
  console.log(
    STREET_VIEW_KEY
      ? `Street View photos: ENABLED (key ends in …${STREET_VIEW_KEY.slice(-4)})`
      : 'Street View photos: DISABLED (no GOOGLE_MAPS_KEY env var)'
  );
  console.log(
    ANTHROPIC_KEY
      ? `AI curse-checker: KEY DETECTED (ends in …${ANTHROPIC_KEY.slice(-4)})`
      : 'AI curse-checker: no ANTHROPIC_API_KEY (Expert Mode AI checks disabled)'
  );
  // Bring up the accounts database if one is configured (safe no-op otherwise).
  db.init().catch((e) => console.error('[db] init error:', e.message));
});
