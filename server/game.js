// Game rules engine. All question answers are computed by the server from the
// hider's true pin — the hider can't lie, the seekers can't peek.

const { getCity, DEFAULT_CITY, haversineMeters } = require('./stations');
const curses = require('./curses');
const ai = require('./ai');

// The city for a given game (custom maps carry their built city on the game)
const cityOf = (game) => game.customCity || getCity(game.cityId);

const RULES = {
  HIDE_ZONE_METERS: 500,   // hiding spot must be this close to chosen station
  WIN_RADIUS_METERS: 15,   // pin-drop accuracy required to find the hider
  CLOSE_RADIUS_METERS: 100, // wrong guesses inside this get a "close" hint
  WRONG_GUESS_PENALTY_MINS: 10,
  CURSE_GIVEUP_MINS: 15,    // time penalty for abandoning a scavenger curse
  STARTING_COINS: 15,
  RIDE_COIN_RATE: 0.6,  // coins earned per minute of riding (longer trips pay more)
  MIN_RIDE_COINS: 3,    // even a one-stop hop is worth this much
  WALK_COIN_RATE: 1.2,  // coins per minute of walking — moving around pays too
  WALK_PACE_MIN_PER_KM: 12, // ~5 km/h
  MAX_WALK_METERS: 1500,    // per walking leg
  GUESS_RANGE_METERS: 50,   // pins must be dropped this close to where you stand
  WIN_RADIUS_OPTIONS: [10, 15, 25, 50], // host picks one in the lobby
  MAX_BUS_WAIT_MINS: 10,    // next-bus wait is a random 1..this, added on ride
  ENDGAME_BONUS_FLAT: 22,   // confirming the zone tops you up by at least this
  STUDY_REWARD: 4,          // coins for a correct answer in study mode
};

const QUESTION_DEFS = {
  radar: {
    label: 'Radar',
    // radiusKm option -> coin cost (tighter = pricier; 0.1/0.25 are endgame tools)
    costs: { 0.1: 7, 0.25: 6, 0.5: 5, 1: 4, 2: 3, 5: 2 },
  },
  thermometer: { label: 'Thermometer', cost: 3 },
  sameLine: { label: 'Line Check', cost: 3 },
  rightStation: { label: 'Right Station', cost: 4 },
  compass: { label: 'Compass', cost: 5 }, // axis: 'ns' | 'ew'
  matching: { label: 'Matching', cost: 4 }, // category -> MATCH_CATEGORIES
  photo: { label: 'Photo' }, // kind -> PHOTO_KINDS; answered by the hider with a screenshot
};

// Street View photo challenges, Jet Lag home-game style
const PHOTO_KINDS = {
  tallest: {
    cost: 5, label: 'tallest structure',
    instructions: 'Screenshot the tallest structure you can see from your Street View spot.',
  },
  sky: {
    cost: 6, label: 'straight up at the sky',
    instructions: 'Point the Street View camera straight up and screenshot the sky (wires, rooflines and trees included).',
  },
  street: {
    cost: 6, label: 'straight down the street',
    instructions: 'Screenshot looking straight down the street, in whichever direction you choose.',
  },
  north: {
    cost: 7, label: 'facing due north',
    instructions: 'Use the Street View compass to face due north, then screenshot what you see.',
  },
};

// Matching-question categories (Jet Lag style). A city only offers a category
// if it has 2+ landmarks of it, so the answer actually narrows the map.
const MATCH_CATEGORIES = {
  borough:   { label: 'borough',             cost: 4, region: true },
  district:  { label: 'district',            cost: 4, region: true },
  ward:      { label: 'ward',                cost: 4, region: true },
  airport:   { label: 'commercial airport',  cost: 4 },
  zoo:       { label: 'zoo',                  cost: 4 },
  amusement: { label: 'amusement park',       cost: 4 },
};

function poisOf(city, category) {
  return (city.pois || []).filter((p) => p.category === category);
}

function nearestPoi(pois, pos) {
  let best = null, bestD = Infinity;
  for (const p of pois) {
    const d = haversineMeters(pos.lat, pos.lng, p.lat, p.lng);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

// Which region (borough/district/ward) a point is in. Each station carries its
// real neighbourhood label, and a hider always hides within a zone of a station,
// so the nearest station's region is the true region — no fuzzy Voronoi cells.
function nearestStation(city, pt) {
  let best = null, bestD = Infinity;
  for (const s of Object.values(city.stations)) {
    const d = haversineMeters(pt.lat, pt.lng, s.lat, s.lng);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best;
}
function regionAt(city, pt) {
  return nearestStation(city, pt)?.region || null;
}

// Categories a city can actually offer (2+ landmarks), with labels + costs
function matchCategoriesFor(city) {
  return Object.entries(MATCH_CATEGORIES)
    .filter(([cat]) => poisOf(city, cat).length >= 2)
    .map(([id, def]) => ({ id, label: def.label, cost: def.cost, region: !!def.region }));
}

const SOLO = {
  BOT_ID: 'BOT',
  BOT_NAME: 'The Phantom',
  PHOTO_COST: 7,
  MIN_SPOT_METERS: 80, // don't hide on the platform itself
};

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function createGame(hostId, hostName, cityId = DEFAULT_CITY, customCity = null) {
  const city = customCity || getCity(cityId);
  const g = {
    code: makeCode(),
    cityId: customCity ? cityId : city.id,
    customCity: customCity || undefined,
    phase: 'lobby', // lobby -> hiding -> seeking -> ended
    hostId,
    players: [{ id: hostId, name: hostName, role: 'hider' }],
    hider: null, // { stationId, lat, lng } — never sent to seekers
    seekerStation: city.startStation,
    winRadius: RULES.WIN_RADIUS_METERS, // host-configurable in the lobby
    walkPos: null, // { lat, lng } when seekers have walked away from their station
    aboard: null, // { lineId, fromStation, wait } while riding a specific line
    thermoStart: null, // { lat, lng, label } once a thermometer reading is started
    stationConfirmed: false, // a Right Station YES unlocks in-app Street View
    clock: 0, // game minutes elapsed
    endgameBonus: false, // coins triple once when the right zone is confirmed
    coins: RULES.STARTING_COINS,
    feed: [], // { kind: 'move'|'question'|'guess'|'system', ... }
    pendingPhoto: null, // { kind, feedIndex } while the hider owes a screenshot
    winner: null,
  };
  return g;
}

// Where the seekers actually stand: walked position, else their station
function seekerPos(game) {
  if (game.walkPos) return game.walkPos;
  const s = cityOf(game).stations[game.seekerStation];
  return { lat: s.lat, lng: s.lng };
}

// "near Castro" while walked, plain station name otherwise
function posLabel(game) {
  const name = cityOf(game).stations[game.seekerStation].name;
  return game.walkPos ? `near ${name}` : name;
}

function walkMinutes(a, b) {
  const km = haversineMeters(a.lat, a.lng, b.lat, b.lng) / 1000;
  return Math.max(1, Math.ceil(km * RULES.WALK_PACE_MIN_PER_KM));
}

function hiderDistFrom(game, pos) {
  return haversineMeters(pos.lat, pos.lng, game.hider.lat, game.hider.lng);
}

// --- Solo mode: an AI hider ("The Phantom") picks a spot and sends one photo ---

function createSoloGame(hostId, hostName, photoAvailable, cityId = DEFAULT_CITY, study = false, bonusCoins = 0, customCity = null, expert = false, curseIds = null) {
  const g = createGame(hostId, hostName, cityId, customCity);
  g.solo = true;
  g.study = !!study; // study mode: riding pays nothing; you earn coins by quizzing yourself
  g.photoAvailable = !!photoAvailable;
  g.photoUsed = false;
  // Expert Mode: the Phantom draws & plays curses on the seeker.
  g.expert = !!expert;
  g.curseIds = Array.isArray(curseIds) ? curseIds : null; // null = all scavenger curses
  g.activeCurse = null; // { kind:'scavenger', id, name, find, check, attempts }
  // career-mode perks can grant a starting-coin head start (0 in normal play)
  const bonus = Math.max(0, Math.min(30, Math.floor(Number(bonusCoins) || 0)));
  if (bonus) g.coins += bonus;
  g.players[0].role = 'seeker';
  g.players.push({ id: SOLO.BOT_ID, name: SOLO.BOT_NAME, role: 'hider' });
  return g;
}

// Study mode: reward for answering one of your own quiz questions correctly.
function earnStudy(game) {
  if (!game.study) return { error: 'Not a study game' };
  game.coins += RULES.STUDY_REWARD;
  game.feed.push({ kind: 'system', clock: game.clock, text: `Answered a study question — +${RULES.STUDY_REWARD} coins.` });
  return { ok: true, coins: game.coins };
}

// Random station weighted by distance from the start (farther = likelier),
// then a random point inside its hide zone
function pickSoloSpot(city) {
  const times = city.travelTimes(city.startStation);
  const ids = Object.keys(city.stations).filter((id) => id !== city.startStation);
  const weights = ids.map((id) => (times[id] || 1) ** 1.5);
  let roll = Math.random() * weights.reduce((a, b) => a + b, 0);
  let stationId = ids[ids.length - 1];
  for (let i = 0; i < ids.length; i++) {
    roll -= weights[i];
    if (roll <= 0) { stationId = ids[i]; break; }
  }
  const st = city.stations[stationId];
  const angle = Math.random() * 2 * Math.PI;
  const r = SOLO.MIN_SPOT_METERS + Math.random() * (RULES.HIDE_ZONE_METERS - SOLO.MIN_SPOT_METERS - 50);
  return {
    stationId,
    lat: st.lat + (r * Math.cos(angle)) / 111320,
    lng: st.lng + (r * Math.sin(angle)) / (111320 * Math.cos((st.lat * Math.PI) / 180)),
  };
}

// Snap a point to the nearest real Street View panorama so the Phantom's
// photo matches the exact pin the seeker must hit
async function snapToStreetView(lat, lng, key) {
  const url = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&radius=120&source=outdoor&key=${key}`;
  try {
    const res = await fetch(url);
    const meta = await res.json();
    if (meta.status === 'OK' && meta.location) return { lat: meta.location.lat, lng: meta.location.lng };
  } catch { /* fall through */ }
  return null;
}

async function placeSoloHider(game, key) {
  const city = cityOf(game);
  for (let i = 0; i < 10; i++) {
    const spot = pickSoloSpot(city);
    let { lat, lng } = spot;
    if (key) {
      const snapped = await snapToStreetView(lat, lng, key);
      if (!snapped) continue;
      lat = snapped.lat;
      lng = snapped.lng;
    }
    const r = setHider(game, SOLO.BOT_ID, spot.stationId, lat, lng);
    if (r.ok) return r; // setHider enforces the hide zone; snap can overshoot it
  }
  const spot = pickSoloSpot(city); // give up on snapping, point is valid by construction
  return setHider(game, SOLO.BOT_ID, spot.stationId, spot.lat, spot.lng);
}

// Tutorial: place the target right at the start station so the guided first
// hunt is short and always winnable.
// The tutorial's target hides a couple of stops down the first line out of the
// start station, right at that station — so the rookie has to learn to ride
// there, confirm the station, and tag them. A generous win radius keeps it
// always winnable wherever Street View drops them on arrival.
function placeTutorialHider(game) {
  const city = cityOf(game);
  const start = city.startStation;
  const line = city.lines.find((l) => l.stops.includes(start) && l.stops.length > 1);
  let target = start;
  if (line) {
    const i = line.stops.indexOf(start);
    const fwd = line.stops[Math.min(i + 2, line.stops.length - 1)];
    const back = line.stops[Math.max(i - 2, 0)];
    target = fwd !== start ? fwd : back;
  }
  const s = city.stations[target];
  game.tutorial = true;
  const r = setHider(game, SOLO.BOT_ID, target, s.lat, s.lng);
  game.winRadius = 100;
  game.coins = 45; // a comfortable budget so a learner never stalls on coins
  return r;
}

// A default camera angle for each photo kind — so an AI photo (and the fallback
// when a human hider doesn't aim) actually matches what was asked for.
function povForKind(kind) {
  switch (kind) {
    case 'sky':     return { heading: Math.floor(Math.random() * 360), pitch: 75, fov: 90 };
    case 'tallest': return { heading: Math.floor(Math.random() * 360), pitch: 15, fov: 80 };
    case 'north':   return { heading: 0,  pitch: 0, fov: 90 };
    case 'street':  return { heading: Math.floor(Math.random() * 360), pitch: 0, fov: 70 };
    default:        return { heading: Math.floor(Math.random() * 360), pitch: 0, fov: 90 };
  }
}

// Fetch one real Street View Static image at a spot/angle as a data URL.
async function fetchStreetViewImage(key, lat, lng, { heading = 0, pitch = 0, fov = 90 } = {}) {
  const h = ((Math.round(heading) % 360) + 360) % 360;
  const p = Math.max(-90, Math.min(90, Math.round(pitch)));
  const f = Math.max(20, Math.min(120, Math.round(fov)));
  const url =
    `https://maps.googleapis.com/maps/api/streetview?size=640x400` +
    `&location=${lat},${lng}&heading=${h}&fov=${f}&pitch=${p}&key=${key}`;
  const res = await fetch(url);
  const ctype = res.headers.get('content-type') || '';
  // Google returns its rejection reason as text/plain (billing off, API not
  // enabled, key restricted, etc.) — log it so the failure isn't a mystery
  if (!res.ok || !ctype.startsWith('image/')) {
    const body = await res.text().catch(() => '');
    console.error(`[streetview] ${res.status} ${ctype} :: ${body.slice(0, 300)}`);
    return { error: `Street View refused: ${body.slice(0, 120) || res.status}` };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { img: `data:image/jpeg;base64,${buf.toString('base64')}` };
}

// Solo: the AI hider answers a photo request with a real Street View image of
// its spot, aimed to match the kind that was asked for. Charged per photo —
// no longer capped at one, so seekers can buy several angles.
async function soloPhoto(game, key, kind) {
  if (!key) return { error: 'Photos are not configured on this server' };
  const def = PHOTO_KINDS[kind] || null;
  const cost = def ? def.cost : SOLO.PHOTO_COST;
  if (game.coins < cost)
    return { error: `Not enough coins (need ${cost}, have ${game.coins})` };
  try {
    const r = await fetchStreetViewImage(key, game.hider.lat, game.hider.lng, povForKind(kind));
    if (r.error) return r;
    game.coins -= cost;
    game.photoUsed = true; // marks "a photo has been taken" (tutorial step, HUD) — no longer a cap
    const label = def ? `The Phantom's photo: ${def.label}` : "The Phantom's photo";
    game.feed.push({
      kind: 'question', clock: game.clock, type: 'photo',
      label, answer: 'PHOTO DELIVERED', cost, img: r.img,
      text: `${label} — delivered`,
    });
    return { ok: true };
  } catch (e) {
    console.error('[streetview] fetch threw:', e.message);
    return { error: 'Street View photo failed — try again' };
  }
}

// A human hider answers a pending photo request straight from the in-app Street
// View: the client sends the angle it's aiming, we grab the matching Static
// image at the hider's real spot. No leaving the game, no manual upload.
async function capturePhoto(game, key, pov = {}) {
  if (!key) return { error: 'Auto-photo is not configured on this server' };
  if (!game.pendingPhoto) return { error: 'No photo has been requested' };
  if (!game.hider) return { error: 'No hider location yet' };
  try {
    const r = await fetchStreetViewImage(key, game.hider.lat, game.hider.lng, pov);
    if (r.error) return r;
    const entry = game.feed[game.pendingPhoto.feedIndex];
    if (entry) { entry.answer = 'PHOTO DELIVERED'; entry.img = r.img; }
    game.pendingPhoto = null;
    return { ok: true };
  } catch (e) {
    console.error('[streetview] capture threw:', e.message);
    return { error: 'Street View photo failed — try again' };
  }
}

// ---- Expert Mode: the Phantom's deck of curses -------------------------------

// Called after the seekers ask a question (solo expert games only). The Phantom
// may play a card: a scavenger curse (blocks asking until cleared), or an
// instant time/coin penalty. `closingIn` guarantees a play when they're hot.
// Apply any card to the seekers — shared by the solo Phantom and the human
// hider. Scavenger & constraint curses set game.activeCurse; time/coin resolve
// instantly. `who` colours the feed line.
function applyCard(game, card, who = 'The Phantom') {
  if (card.kind === 'scavenger') {
    game.activeCurse = { kind: 'scavenger', id: card.id, name: card.name, find: card.find, check: card.check, attempts: 0 };
    game.feed.push({
      kind: 'curse', clock: game.clock,
      text: `⚡ ${who} curses you: ${card.find} You can't ask or guess until you do.`,
      curse: { name: card.name, find: card.find },
    });
  } else if (card.kind === 'constraint') {
    game.activeCurse = {
      kind: 'constraint', id: card.id, name: card.name, find: card.find,
      ctype: card.ctype, mins: card.mins, prevStation: game.prevStation || null,
    };
    game.feed.push({
      kind: 'curse', clock: game.clock,
      text: `⚡ ${who} curses you: ${card.name} — ${card.find}`,
      curse: { name: card.name, find: card.find },
    });
  } else if (card.kind === 'time') {
    game.clock += card.minutes;
    game.feed.push({ kind: 'curse', clock: game.clock, text: `⚡ ${card.text}` });
  } else if (card.kind === 'coins') {
    game.coins = Math.max(0, game.coins - card.amount);
    game.feed.push({ kind: 'curse', clock: game.clock, text: `⚡ ${card.text}` });
  }
}

function activeConstraint(game) {
  return game.activeCurse && game.activeCurse.kind === 'constraint' ? game.activeCurse : null;
}
// Lift a constraint curse once the seeker has complied.
function clearConstraint(game) {
  const c = game.activeCurse;
  if (!c) return;
  game.activeCurse = null;
  game.feed.push({ kind: 'curse', clock: game.clock, text: `✅ Curse lifted — ${c.name}.` });
}

// Solo "how close are the seekers?" score, updated after each question. Drives
// how aggressively the Phantom curses and which cards it reaches for.
function updateThreat(game, type, answer, params = {}) {
  if (!game.solo) return;
  let t = game.threat || 0;
  const yes = typeof answer === 'string' && answer.startsWith('YES');
  if (type === 'rightStation' && yes) t = 12;                 // they found the station — max
  else if (type === 'radar') {
    const r = Number(params.radiusKm);
    if (yes) t += r <= 0.5 ? 5 : r <= 1 ? 4 : r <= 2 ? 2 : 1; // small-radius YES = very close
    else t = Math.max(0, t - 1.5);                            // ruled a zone out
  } else if (type === 'thermometer') t += answer === 'WARMER' ? 2.5 : -1;
  else if (type === 'sameLine' && yes) t += 2;
  else if (type === 'matching' && yes) t += 2;
  else if (type === 'compass') t += 0.5;
  game.threat = Math.max(0, Math.min(12, t));
}

// Pick the card the solo Phantom plays, biased by how close the seekers are:
// far → chip away with time/coin; closing in → stall hard with a scavenger or a
// movement constraint. Respects the per-map scavenger selection.
function choosePhantomCard(game, threat, seed) {
  const aiOK = ai.enabled;
  const scav = (tiers) => {
    const pool = curses.SCAVENGER.filter(
      (c) => (!game.curseIds || game.curseIds.includes(c.id)) && (!tiers || tiers.includes(c.tier)),
    );
    return pool.length ? curses.wrapScavenger(pool[Math.floor(Math.random() * pool.length)]) : null;
  };
  if (seed) return (aiOK && scav()) || curses.pickConstraint();        // opener: unmistakable
  if (threat >= 6) return (aiOK && scav(['hard', 'medium'])) || curses.pickConstraint(); // stall hard
  if (threat >= 3) {
    const r = Math.random();
    if (r < 0.5 && aiOK) return scav(['easy', 'medium']) || curses.pickConstraint();
    if (r < 0.8) return curses.pickConstraint();
    return curses.pickSpecial();
  }
  const r = Math.random();                                             // far: chip away
  if (r < 0.55) return curses.pickSpecial();
  if (r < 0.8) return curses.pickConstraint();
  return (aiOK && scav(['easy'])) || curses.pickSpecial();
}

// Solo: after a seeker question, the Phantom may play a card. Smarter now —
// probability and card choice track the threat score, with a short cooldown so
// it never chains curses turn after turn.
function maybePlayCurse(game) {
  if (!game.expert || !game.solo || game.phase !== 'seeking') return;
  if (game.activeCurse) return;                       // one curse at a time
  const seed = !game.playedFirstCard;
  // cooldown: no new curse within 4 min of game clock of the last one
  if (!seed && game.lastCurseClock != null && game.clock - game.lastCurseClock < 4) return;
  const threat = game.threat || 0;
  const p = seed ? 1 : Math.min(0.85, 0.12 + threat * 0.08); // rises as they close in
  if (Math.random() > p) return;
  const card = choosePhantomCard(game, threat, seed);
  if (!card) return;
  applyCard(game, card, 'The Phantom');
  game.playedFirstCard = true;
  game.lastCurseClock = game.clock;
}

// Seeker submits a Street View view as proof — the AI judges it.
async function curseProof(game, key, pov = {}) {
  const c = game.activeCurse;
  if (!c || c.kind !== 'scavenger') return { error: 'You are not cursed right now' };
  if (!ai.enabled) return { error: 'The AI checker is not configured on this server' };
  if (!key) return { error: 'Street View is not configured on this server' };
  const lat = Number(pov.lat), lng = Number(pov.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { error: 'No Street View position to check' };
  const shot = await fetchStreetViewImage(key, lat, lng, pov);
  if (shot.error) return shot;
  c.attempts = (c.attempts || 0) + 1;
  const verdict = await ai.checkScavenger(shot.img, c.find, c.check);
  if (verdict.error) return verdict;
  if (verdict.pass) {
    game.feed.push({ kind: 'system', clock: game.clock, text: `✅ Curse lifted — found ${c.name.toLowerCase()}. ${verdict.reason || ''}`.trim() });
    game.activeCurse = null;
    return { ok: true, pass: true, reason: verdict.reason };
  }
  return { ok: true, pass: false, reason: verdict.reason || 'Not spotted — keep looking.' };
}

// ---- Multiplayer: the human hider's deck (draw / keep / play) ----------------

// How many cards a question lets the hider draw, and how many they keep.
const DRAW_RULES = {
  photo: { draw: 1, keep: 1 },
  matching: { draw: 3, keep: 1 },
};
const DEFAULT_DRAW = { draw: 2, keep: 1 };
const HAND_CAP = 6;

// Card fields safe to show (never the AI `check` prompt).
function safeCard(c) {
  if (c.kind === 'scavenger') return { kind: 'scavenger', id: c.id, name: c.name, find: c.find, tier: c.tier };
  if (c.kind === 'constraint') return { kind: 'constraint', id: c.id, name: c.name, find: c.find, ctype: c.ctype };
  return { kind: c.kind, id: c.id, name: c.name, text: c.text, minutes: c.minutes, amount: c.amount };
}

// A seeker asked a question → deal the hider a draw to choose from.
function dealDraw(game, questionType) {
  if (!game.expert || game.solo || game.phase !== 'seeking') return;
  if (game.pendingDraw) return; // resolve the last draw first
  const rule = DRAW_RULES[questionType] || DEFAULT_DRAW;
  const cards = [];
  for (let i = 0; i < rule.draw; i++) cards.push(curses.drawCard({ scavengerIds: game.curseIds, aiEnabled: ai.enabled }));
  game.pendingDraw = { cards, keep: rule.keep };
}

// Hider keeps chosen cards from the pending draw (up to the keep limit).
function keepDrawn(game, keepIndexes = []) {
  const pd = game.pendingDraw;
  if (!pd) return { error: 'Nothing to keep right now' };
  game.hiderHand = game.hiderHand || [];
  const idx = [...new Set(keepIndexes.map(Number).filter((n) => n >= 0 && n < pd.cards.length))].slice(0, pd.keep);
  for (const i of idx) game.hiderHand.push(pd.cards[i]);
  while (game.hiderHand.length > HAND_CAP) game.hiderHand.shift(); // oldest falls off
  game.pendingDraw = null;
  return { ok: true };
}

// Hider plays a card from hand onto the seekers.
function playHandCard(game, handIndex) {
  if (!game.expert || game.solo || game.phase !== 'seeking') return { error: 'Not an expert game in play' };
  const hand = game.hiderHand || [];
  const card = hand[handIndex];
  if (!card) return { error: 'No such card' };
  const isCurse = card.kind === 'scavenger' || card.kind === 'constraint';
  if (isCurse && game.activeCurse) return { error: 'A curse is already on the seekers — wait for it to clear' };
  applyCard(game, card, 'The hider');
  hand.splice(handIndex, 1);
  return { ok: true };
}

// Give up a scavenger curse: it lifts, but the clock jumps.
function giveUpCurse(game) {
  const c = game.activeCurse;
  if (!c || c.kind !== 'scavenger') return { error: 'You are not cursed right now' };
  game.clock += RULES.CURSE_GIVEUP_MINS;
  game.feed.push({ kind: 'system', clock: game.clock, text: `Gave up the curse (${c.name.toLowerCase()}) — +${RULES.CURSE_GIVEUP_MINS} min.` });
  game.activeCurse = null;
  return { ok: true };
}

// Lobby-only game options (host sets them before start)
function setOptions(game, opts = {}) {
  if (game.phase !== 'lobby') return { error: 'Options are locked once the game starts' };
  if (opts.winRadius !== undefined) {
    const r = Number(opts.winRadius);
    if (!RULES.WIN_RADIUS_OPTIONS.includes(r)) return { error: 'Invalid tag distance' };
    game.winRadius = r;
  }
  if (opts.expert !== undefined) {
    game.expert = !!opts.expert;
    if (game.expert) { game.hiderHand = game.hiderHand || []; game.pendingDraw = game.pendingDraw || null; }
  }
  return { ok: true };
}

function setHider(game, playerId, stationId, lat, lng) {
  const city = cityOf(game);
  const station = city.stations[stationId];
  if (!station) return { error: 'Unknown station' };
  const d = haversineMeters(station.lat, station.lng, lat, lng);
  if (d > RULES.HIDE_ZONE_METERS) {
    return { error: `Hiding spot must be within ${RULES.HIDE_ZONE_METERS}m of ${station.name} (you were ${Math.round(d)}m away)` };
  }
  game.hider = { playerId, stationId, lat, lng };
  game.phase = 'seeking';
  const startName = city.stations[city.startStation].name;
  game.feed.push({ kind: 'system', clock: 0, text: `The hider is hidden. Seekers depart ${startName}.` });
  return { ok: true };
}

// Longer rides pay more — coins scale with the time spent riding
function rideCoins(rideMins) {
  return Math.max(RULES.MIN_RIDE_COINS, Math.round(rideMins * RULES.RIDE_COIN_RATE));
}

// Minutes until the next bus to a destination. Deterministic from where you
// stand, the destination, and the current clock — so it's stable while you
// plan, matches what you're charged when you ride, and refreshes every time
// the clock moves (a ride or a walk). Feels like catching a real bus.
function busWait(game, toStationId) {
  const seed = `${game.seekerStation}|${toStationId}|${game.clock}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 1 + ((h >>> 0) % RULES.MAX_BUS_WAIT_MINS); // 1..MAX
}

// Which lines stop at a station, and the next-arrival wait for each. The wait
// is deterministic from station+line+clock, so it's stable while you decide and
// refreshes as the clock advances (like a real arrivals board).
function linesAt(city, stationId) {
  return city.lines.filter((l) => l.stops.includes(stationId));
}
function lineWait(game, lineId) {
  const seed = `L|${game.seekerStation}|${lineId}|${game.clock}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 1 + ((h >>> 0) % RULES.MAX_BUS_WAIT_MINS);
}
// Minutes to ride one line between two of its stops (sum of the hops between).
function alongLineMins(line, fromId, toId) {
  const a = line.stops.indexOf(fromId), b = line.stops.indexOf(toId);
  if (a < 0 || b < 0) return null;
  const lo = Math.min(a, b), hi = Math.max(a, b);
  let m = 0;
  for (let i = lo; i < hi; i++) m += line.hops[i];
  return m;
}

// Board a specific line at the current station: wait for it to arrive, then
// you're "on" the vehicle until you tell the driver your stop (disembark).
function board(game, lineId) {
  if (game.aboard) return { error: 'You are already on a vehicle' };
  const con = activeConstraint(game);
  if (con?.ctype === 'walkonce') return { error: `Walk only — ${con.find}` };
  const city = cityOf(game);
  const line = city.lines.find((l) => l.id === lineId);
  if (!line) return { error: 'Unknown line' };
  if (!line.stops.includes(game.seekerStation)) return { error: 'That line does not stop here' };
  const wait = lineWait(game, lineId);
  const walkBack = game.walkPos ? walkMinutes(game.walkPos, city.stations[game.seekerStation]) : 0;
  game.clock += wait + walkBack;
  game.walkPos = null;
  game.aboard = { lineId, fromStation: game.seekerStation, wait };
  const noun = city.vehicle === 'bus' ? 'bus' : 'train';
  game.feed.push({
    kind: 'system', clock: game.clock,
    text: `Waited ${wait} min at ${city.stations[game.seekerStation].name} and boarded the ${line.name} ${noun}.`,
  });
  return { ok: true };
}

// Tell the driver your stop: ride the boarded line there and get off.
function disembark(game, toStationId) {
  if (!game.aboard) return { error: 'You are not on a vehicle' };
  const city = cityOf(game);
  const line = city.lines.find((l) => l.id === game.aboard.lineId);
  if (!line) { game.aboard = null; return { error: 'Your line vanished' }; }
  if (!line.stops.includes(toStationId)) return { error: 'That stop is not on this line' };
  const from = game.aboard.fromStation;
  if (toStationId === from) { // got off where you boarded — just step back onto the platform
    game.aboard = null;
    game.feed.push({ kind: 'system', clock: game.clock, text: `Stepped back off at ${city.stations[from].name}.` });
    return { ok: true };
  }
  const con = activeConstraint(game);
  if (con?.ctype === 'backtrack' && con.prevStation && toStationId !== con.prevStation) {
    game.aboard = null; // they boarded; make them re-board toward the right stop
    return { error: `Backtrack — ride back to ${city.stations[con.prevStation]?.name || 'the stop you just left'}.` };
  }
  if (con?.ctype === 'dwell') game.clock += con.mins || 6;
  const rideMins = alongLineMins(line, from, toStationId);
  const earned = game.study ? 0 : rideCoins(rideMins);
  game.clock += rideMins;
  game.coins += earned;
  game.prevStation = from;
  game.seekerStation = toStationId;
  game.aboard = null;
  game.feed.push({
    kind: 'move', clock: game.clock, from, to: toStationId, mins: rideMins,
    text: `Rode the ${line.name} to ${city.stations[toStationId].name} (${rideMins} min, +${earned} coins).`,
  });
  if (con && (con.ctype === 'backtrack' || con.ctype === 'moveonce' || con.ctype === 'dwell')) clearConstraint(game);
  return { ok: true };
}

function move(game, toStationId) {
  const city = cityOf(game);
  if (!city.stations[toStationId]) return { error: 'Unknown station' };
  if (toStationId === game.seekerStation && !game.walkPos) return { error: 'Already there' };
  // Constraint curses that reshape a ride
  const con = activeConstraint(game);
  if (con?.ctype === 'walkonce') return { error: `Walk only — ${con.find}` };
  if (con?.ctype === 'backtrack' && con.prevStation && toStationId !== con.prevStation)
    return { error: `Backtrack — your next ride must return to ${city.stations[con.prevStation]?.name || 'the stop you just left'}.` };
  if (con?.ctype === 'dwell') game.clock += con.mins || 6; // one-time slow-down
  const times = city.travelTimes(game.seekerStation);
  const rideMins = times[toStationId] || 0;
  // walked seekers first walk back to their station before riding
  const walkBack = game.walkPos ? walkMinutes(game.walkPos, city.stations[game.seekerStation]) : 0;
  const waitMins = busWait(game, toStationId); // time spent waiting for the next bus
  const mins = rideMins + walkBack + waitMins;
  const earned = game.study ? 0 : rideCoins(rideMins);
  game.clock += mins;
  game.coins += earned;
  game.feed.push({
    kind: 'move', clock: game.clock,
    from: game.seekerStation, to: toStationId, mins, waitMins,
    text: `Seekers ${walkBack ? `walked back to ${city.stations[game.seekerStation].name} and ` : ''}waited ${waitMins} min, then rode to ${city.stations[toStationId].name} (${mins} min total, +${earned} coins)`,
  });
  game.prevStation = game.seekerStation;
  game.seekerStation = toStationId;
  game.walkPos = null;
  // a completed ride satisfies backtrack / move-once / the one-time slow-down
  if (con && (con.ctype === 'backtrack' || con.ctype === 'moveonce' || con.ctype === 'dwell')) clearConstraint(game);
  return { ok: true };
}

function walk(game, lat, lng) {
  const pos = seekerPos(game);
  const meters = haversineMeters(pos.lat, pos.lng, lat, lng);
  if (meters > RULES.MAX_WALK_METERS)
    return { error: `Too far to walk in one go (${Math.round(meters)}m, max ${RULES.MAX_WALK_METERS}m) — ride instead` };
  const con = activeConstraint(game);
  if (con?.ctype === 'dwell') game.clock += con.mins || 6;
  const mins = walkMinutes(pos, { lat, lng });
  const earned = game.study ? 0 : Math.max(1, Math.round(mins * RULES.WALK_COIN_RATE));
  game.clock += mins;
  game.coins += earned;
  game.walkPos = { lat, lng };
  game.feed.push({
    kind: 'walk', clock: game.clock, lat, lng, mins,
    text: `Seekers walked ${Math.round(meters)}m ${posLabel(game)} (${mins} min, +${earned} coins)`,
  });
  // walking satisfies walk-only / move-once / the one-time slow-down
  if (con && (con.ctype === 'walkonce' || con.ctype === 'moveonce' || con.ctype === 'dwell')) clearConstraint(game);
  return { ok: true };
}

function ask(game, type, params = {}) {
  if (game.activeCurse?.kind === 'scavenger')
    return { error: `You're cursed — ${game.activeCurse.find} Clear it before asking again.` };
  const noPeek = activeConstraint(game);
  if (noPeek?.ctype === 'moveonce')
    return { error: `No peeking — ${noPeek.find}` };
  const def = QUESTION_DEFS[type];
  if (!def) return { error: 'Unknown question type' };

  let answer, label, extra = {};
  const city = cityOf(game);
  const here = seekerPos(game);
  const hereLabel = posLabel(game);

  // Thermometer is a two-step tool: start it here (free), move, then read it.
  if (type === 'thermometer' && params.action === 'start') {
    game.thermoStart = { lat: here.lat, lng: here.lng, label: hereLabel };
    game.feed.push({ kind: 'system', clock: game.clock, text: `Thermometer started at ${hereLabel}. Move, then read it.` });
    return { ok: true };
  }

  // Resolve cost and validate BEFORE touching any state
  let cost;
  if (type === 'radar') {
    cost = def.costs[Number(params.radiusKm)];
    if (!cost) return { error: 'Invalid radar radius' };
  } else if (type === 'photo') {
    cost = PHOTO_KINDS[params.kind]?.cost;
    if (!cost) return { error: 'Invalid photo kind' };
    if (game.pendingPhoto) return { error: 'The hider still owes you a photo — wait for it' };
  } else if (type === 'matching') {
    const cat = MATCH_CATEGORIES[params.category];
    if (!cat) return { error: 'Invalid matching category' };
    if (poisOf(city, params.category).length < 2)
      return { error: `Not enough ${cat.label}s in this city to compare` };
    cost = cat.cost;
  } else {
    cost = def.cost;
  }
  if (game.coins < cost) return { error: `Not enough coins (need ${cost}, have ${game.coins})` };
  if (type === 'thermometer') {
    if (!game.thermoStart) return { error: 'Start the thermometer first, then move and read it' };
    if (haversineMeters(game.thermoStart.lat, game.thermoStart.lng, here.lat, here.lng) < 30)
      return { error: 'Move away from where you started before reading the thermometer' };
  }

  if (type === 'radar') {
    const radiusKm = Number(params.radiusKm);
    const d = hiderDistFrom(game, here);
    answer = d <= radiusKm * 1000 ? 'YES — inside' : 'NO — outside';
    label = `Radar ${radiusKm}km from ${hereLabel}: is the hider inside?`;
    extra = { center: { lat: here.lat, lng: here.lng }, radiusKm };
  } else if (type === 'thermometer') {
    const dNow = hiderDistFrom(game, here);
    const dStart = hiderDistFrom(game, game.thermoStart);
    answer = dNow < dStart ? 'WARMER' : dNow > dStart ? 'COLDER' : 'SAME';
    label = `Thermometer: ${game.thermoStart.label} → ${hereLabel}`;
    // carry both points so the map can grey the colder half (perpendicular bisector)
    extra = {
      thermoFrom: { lat: game.thermoStart.lat, lng: game.thermoStart.lng },
      thermoTo: { lat: here.lat, lng: here.lng },
    };
    game.thermoStart = null;
  } else if (type === 'rightStation') {
    const right = game.seekerStation === game.hider.stationId;
    answer = right ? 'YES — this is it' : 'NO — wrong station';
    label = `Right Station: is ${city.stations[game.seekerStation].name} the hider's home station?`;
    extra = { stationId: game.seekerStation };
    if (right) game.stationConfirmed = true; // unlocks in-app Street View
  } else if (type === 'sameLine') {
    const seekerLines = city.stationLines[game.seekerStation];
    const hiderLines = city.stationLines[game.hider.stationId];
    const shared = seekerLines.some((l) => hiderLines.includes(l));
    answer = shared ? 'YES — shares a line' : 'NO — different lines';
    label = `Line Check: does the hider's station share a line with ${city.stations[game.seekerStation].name}?`;
    extra = { stationId: game.seekerStation };
  } else if (type === 'compass') {
    const axis = params.axis === 'ew' ? 'ew' : 'ns';
    if (axis === 'ns') {
      answer = game.hider.lat > here.lat ? 'NORTH' : 'SOUTH';
      label = `Compass N/S of ${hereLabel}`;
    } else {
      answer = game.hider.lng > here.lng ? 'EAST' : 'WEST';
      label = `Compass E/W of ${hereLabel}`;
    }
    extra = { center: { lat: here.lat, lng: here.lng }, axis };
  } else if (type === 'matching') {
    const cat = MATCH_CATEGORIES[params.category];
    const pois = poisOf(city, params.category);
    if (cat.region) {
      // regions: compare the real neighbourhood you're standing in
      const ourId = regionAt(city, here);
      const hiderStation = city.stations[game.hider.stationId];
      const theirId = hiderStation?.region || regionAt(city, { lat: game.hider.lat, lng: game.hider.lng });
      const same = ourId === theirId;
      const ourName = pois.find((p) => p.id === ourId)?.name || ourId;
      answer = same ? `YES — same ${cat.label}` : `NO — different ${cat.label}`;
      label = `Region: are you in the same ${cat.label} as us? (ours: ${ourName})`;
      extra = { category: params.category, poiId: ourId, region: true };
    } else {
      const ours = nearestPoi(pois, here);
      const theirs = nearestPoi(pois, { lat: game.hider.lat, lng: game.hider.lng });
      const same = ours.id === theirs.id;
      answer = same ? `YES — same ${cat.label}` : `NO — different ${cat.label}`;
      label = `Matching: is your nearest ${cat.label} the same as ours? (ours: ${ours.name})`;
      extra = { category: params.category, poiId: ours.id, region: false };
    }
  } else if (type === 'photo') {
    const kind = PHOTO_KINDS[params.kind];
    answer = 'WAITING FOR THE HIDER…';
    label = `Photo request: ${kind.label}`;
    game.pendingPhoto = { kind: params.kind, feedIndex: game.feed.length };
  }

  game.coins -= cost;
  game.feed.push({ kind: 'question', clock: game.clock, type, label, answer, cost, text: `${label} — ${answer}`, ...extra });
  updateThreat(game, type, answer, params); // solo: track how close the seekers are

  // Endgame bonus: confirming the hider's zone triples the coin purse, once
  // per game — so the final hunt isn't starved by question costs.
  const confirmedZone =
    (type === 'rightStation' && answer.startsWith('YES')) ||
    (type === 'radar' && Number(params.radiusKm) <= 0.25 && answer.startsWith('YES'));
  if (!game.endgameBonus && confirmedZone) {
    game.endgameBonus = true;
    // triple the purse, but always top it up by at least a flat amount so a
    // near-empty wallet still gets a real endgame boost (3× of 1 is only 3).
    game.coins = Math.max(game.coins * 3, game.coins + RULES.ENDGAME_BONUS_FLAT);
    game.feed.push({
      kind: 'system', clock: game.clock,
      text: `ZONE CONFIRMED — endgame boost! Coins topped up to ${game.coins}.`,
    });
  }
  return { ok: true, answer };
}

// Hider delivers the screenshot for the pending photo request
function photoReply(game, img) {
  if (!game.pendingPhoto) return { error: 'No photo has been requested' };
  if (typeof img !== 'string' || !img.startsWith('data:image/'))
    return { error: 'Send an image file' };
  if (img.length > 1_500_000) return { error: 'Image too large — try a smaller screenshot' };
  const entry = game.feed[game.pendingPhoto.feedIndex];
  entry.answer = 'PHOTO DELIVERED';
  entry.img = img;
  game.pendingPhoto = null;
  return { ok: true };
}

function guess(game, lat, lng) {
  if (game.activeCurse?.kind === 'scavenger')
    return { error: `You're cursed — ${game.activeCurse.find} Clear it before you can tag.` };
  // you have to actually walk to the hider — pins only drop near where you stand
  const pos = seekerPos(game);
  const reach = haversineMeters(pos.lat, pos.lng, lat, lng);
  if (reach > RULES.GUESS_RANGE_METERS)
    return { error: `Too far to tag — that pin is ${Math.round(reach)}m from you (max ${RULES.GUESS_RANGE_METERS}m). Walk closer first.` };
  const d = haversineMeters(lat, lng, game.hider.lat, game.hider.lng);
  if (d <= game.winRadius) {
    game.phase = 'ended';
    game.winner = 'seekers';
    game.feed.push({
      kind: 'guess', clock: game.clock, lat, lng, hit: true,
      text: `FOUND! Pin landed ${Math.round(d)}m from the hider. Hider survived ${game.clock} game-minutes.`,
    });
    return { ok: true, hit: true, distance: d };
  }
  game.clock += RULES.WRONG_GUESS_PENALTY_MINS;
  const close = d <= RULES.CLOSE_RADIUS_METERS;
  game.feed.push({
    kind: 'guess', clock: game.clock, lat, lng, hit: false, close,
    text: close
      ? `Wrong pin — but CLOSE (within ${RULES.CLOSE_RADIUS_METERS}m). +${RULES.WRONG_GUESS_PENALTY_MINS} min penalty.`
      : `Wrong pin. +${RULES.WRONG_GUESS_PENALTY_MINS} min penalty.`,
  });
  return { ok: true, hit: false, close };
}

// What each role is allowed to see
function viewFor(game, playerId) {
  const player = game.players.find((p) => p.id === playerId);
  const isHider = player?.role === 'hider';
  const base = {
    code: game.code,
    cityId: game.cityId,
    phase: game.phase,
    hostId: game.hostId,
    players: game.players,
    you: player,
    seekerStation: game.seekerStation,
    walkPos: game.walkPos,
    seekerPos: seekerPos(game),
    aboard: game.aboard,
    thermoStart: game.thermoStart,
    stationConfirmed: game.stationConfirmed || false,
    clock: game.clock,
    coins: game.coins,
    feed: game.feed,
    pendingPhoto: game.pendingPhoto,
    solo: game.solo || false,
    study: game.study || false,
    photoAvailable: game.photoAvailable || false,
    photoUsed: game.photoUsed || false,
    expert: game.expert || false,
    activeCurse: game.activeCurse
      ? { kind: game.activeCurse.kind, name: game.activeCurse.name, find: game.activeCurse.find, ctype: game.activeCurse.ctype || null, attempts: game.activeCurse.attempts || 0 }
      : null,
    winner: game.winner,
    rules: { ...RULES, WIN_RADIUS_METERS: game.winRadius },
  };
  // Expert multiplayer: the hider sees their own deck (never the seekers)
  if (isHider && game.expert && !game.solo) {
    base.hiderHand = (game.hiderHand || []).map(safeCard);
    base.pendingDraw = game.pendingDraw ? { cards: game.pendingDraw.cards.map(safeCard), keep: game.pendingDraw.keep } : null;
  }
  // the tutorial openly tells the rookie which station to ride to
  if (game.tutorial && game.hider) base.tutorialTarget = game.hider.stationId;
  // Hider location revealed only to the hider, or to everyone once the game ends
  if (isHider || game.phase === 'ended') base.hider = game.hider;
  // Travel times from the seekers' current station (for the move UI),
  // including the walk back to the platform if they've wandered off
  if (game.phase === 'seeking') {
    const city = cityOf(game);
    const t = city.travelTimes(game.seekerStation);
    const wb = game.walkPos ? walkMinutes(game.walkPos, city.stations[game.seekerStation]) : 0;
    base.travelTimes = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v + wb]));
    // next-bus wait for each destination, shown in the classic Bus Schedule
    base.busWaits = Object.fromEntries(Object.keys(t).map((k) => [k, busWait(game, k)]));
    // arrivals board: the lines that stop here and when each next arrives
    base.lineWaits = Object.fromEntries(linesAt(city, game.seekerStation).map((l) => [l.id, lineWait(game, l.id)]));
  }
  return base;
}

module.exports = {
  RULES, QUESTION_DEFS, PHOTO_KINDS, SOLO, MATCH_CATEGORIES, matchCategoriesFor,
  createGame, setOptions, setHider, move, walk, ask, guess, photoReply, capturePhoto, viewFor,
  board, disembark, linesAt, alongLineMins,
  createSoloGame, placeSoloHider, placeTutorialHider, soloPhoto, pickSoloSpot, earnStudy,
  maybePlayCurse, curseProof, giveUpCurse,
  dealDraw, keepDrawn, playHandCard,
};
