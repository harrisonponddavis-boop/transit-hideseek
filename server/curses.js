// Expert Mode card catalog. The hider (the AI Phantom in solo) draws from a
// deck of CURSES and TIME/RESOURCE cards and plays them on the seekers.
//
//  - scavenger : "go find X in Street View" — cleared by an AI photo check.
//  - time      : adds minutes to the game clock.
//  - coins     : drains the seekers' question budget.
//
// Scavenger curses are tiered by how findable-anywhere they are, and each
// carries `find` (what the seeker is told) and `check` (what the AI looks for).

const SCAVENGER = [
  // ---- easy: on almost any street ----
  { id: 'car',        tier: 'easy', name: 'A parked car',        find: 'Find any parked car and aim your camera at it.',            check: 'a parked car or other automobile' },
  { id: 'tree',       tier: 'easy', name: 'A tree',              find: 'Find a tree or some greenery.',                             check: 'a tree or visible plants/greenery' },
  { id: 'sign',       tier: 'easy', name: 'A street sign',       find: 'Find a street or road sign.',                               check: 'a street sign, road sign, or traffic sign' },
  { id: 'storefront', tier: 'easy', name: 'A storefront',        find: 'Find a shop or storefront.',                                check: 'a shop, store, or business storefront' },
  { id: 'door',       tier: 'easy', name: 'A doorway',           find: 'Find a doorway or building entrance.',                      check: 'a door or building entrance' },
  { id: 'crosswalk',  tier: 'easy', name: 'A crosswalk',         find: 'Find a crosswalk — the painted stripes.',                   check: 'a pedestrian crosswalk or zebra-stripe road marking' },
  { id: 'bike',       tier: 'easy', name: 'A bike or scooter',   find: 'Find a parked bicycle or scooter.',                         check: 'a bicycle, moped, or scooter' },
  // ---- medium: most built-up areas ----
  { id: 'restaurant', tier: 'medium', name: 'A restaurant',      find: 'Find a restaurant or café.',                                check: 'a restaurant, café, bar, or eatery (signage counts)' },
  { id: 'bus',        tier: 'medium', name: 'A bus or taxi',     find: 'Find a bus or a taxi.',                                     check: 'a bus or a taxi' },
  { id: 'light',      tier: 'medium', name: 'A traffic light',   find: 'Find a traffic light.',                                     check: 'a traffic signal / stoplight' },
  { id: 'hydrant',    tier: 'medium', name: 'A fire hydrant',    find: 'Find a fire hydrant.',                                      check: 'a fire hydrant' },
  { id: 'awning',     tier: 'medium', name: 'An awning',         find: 'Find an awning or outdoor café seating.',                   check: 'an awning, canopy, or outdoor seating' },
  { id: 'shop',       tier: 'medium', name: 'A named shop',      find: 'Find a pharmacy, bakery, or bank.',                         check: 'a pharmacy, bakery, bank, or similar named shop' },
  { id: 'bin',        tier: 'medium', name: 'A bin',             find: 'Find a trash or recycling bin.',                            check: 'a trash can, bin, or dumpster' },
  // ---- hard: the mean cards (rare) ----
  { id: 'colorbldg',  tier: 'hard', name: 'A coloured building', find: 'Find a brightly coloured building (not grey or white).',    check: 'a building with a distinctly coloured facade (red, blue, yellow, green, etc.)' },
  { id: 'statue',     tier: 'hard', name: 'A statue',            find: 'Find a statue or monument.',                                check: 'a statue, sculpture, or monument' },
  { id: 'church',     tier: 'hard', name: 'A place of worship',  find: 'Find a church or place of worship.',                        check: 'a church, temple, mosque, or place of worship (a steeple/spire counts)' },
  { id: 'bridge',     tier: 'hard', name: 'A bridge',            find: 'Find a bridge or overpass.',                                check: 'a bridge or overpass' },
  { id: 'water',      tier: 'hard', name: 'Water',              find: 'Find water — a river, canal, or fountain.',                 check: 'visible water: a river, canal, lake, sea, or fountain' },
  { id: 'gas',        tier: 'hard', name: 'A gas station',       find: 'Find a gas station.',                                       check: 'a gas / petrol station' },
  { id: 'construct',  tier: 'hard', name: 'Construction',        find: 'Find construction or scaffolding.',                         check: 'construction work, scaffolding, or a crane' },
  { id: 'mural',      tier: 'hard', name: 'Street art',          find: 'Find street art or a mural.',                               check: 'street art, a mural, or prominent graffiti' },
];

// Time / resource cards (always in the deck; not per-map selectable).
const SPECIAL = [
  { id: 't10',  type: 'time',  name: '+10 minutes',   minutes: 10, text: 'Delayed! +10 minutes on the clock.' },
  { id: 't15',  type: 'time',  name: '+15 minutes',   minutes: 15, text: 'Badly delayed! +15 minutes on the clock.' },
  { id: 'c3',   type: 'coins', name: 'Lose 3 coins',  amount: 3,   text: 'Pickpocketed — you lose 3 coins.' },
  { id: 'c5',   type: 'coins', name: 'Lose 5 coins',  amount: 5,   text: 'Robbed — you lose 5 coins.' },
];

// Constraint curses: no AI, no Street View — the game engine enforces them from
// movement state and clears them the moment the seeker complies. Unlike a
// scavenger curse, the seeker isn't frozen out of everything — the constraint
// just reshapes their next move (and the clock keeps ticking).
//  - walkonce : can't ride until you get off and walk somewhere.
//  - moveonce : can't ask a question until you make a move.
//  - backtrack: your next ride must return to the stop you just left.
//  - dwell    : your next trip is slowed — +mins added once.
const CONSTRAINT = [
  { id: 'walkonly',  ctype: 'walkonce',  name: 'Walk only',  find: 'No riding — get off the system and walk somewhere before you board again.' },
  { id: 'nopeek',    ctype: 'moveonce',  name: 'No peeking', find: 'No questions until you make a move (ride or walk).' },
  { id: 'backtrack', ctype: 'backtrack', name: 'Backtrack',  find: 'Your next ride must return to the stop you just left.' },
  { id: 'slowzone',  ctype: 'dwell', mins: 6, name: 'Slow zone', find: 'Signal trouble — your next trip drags, +6 min added when you move.' },
];

const SCAV_BY_ID = Object.fromEntries(SCAVENGER.map((c) => [c.id, c]));
const allScavengerIds = () => SCAVENGER.map((c) => c.id);
const scavengerById = (id) => SCAV_BY_ID[id] || null;

// Weighted pick among enabled scavenger ids — hard tier is rarer so the mean
// cards are a thrill, not a wall.
const TIER_WEIGHT = { easy: 4, medium: 3, hard: 1 };
function pickScavenger(ids, rnd = Math.random) {
  const pool = (ids && ids.length ? ids : allScavengerIds())
    .map(scavengerById).filter(Boolean);
  if (!pool.length) return null;
  const weights = pool.map((c) => TIER_WEIGHT[c.tier] || 1);
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rnd() * total;
  for (let i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) return pool[i]; }
  return pool[pool.length - 1];
}

// Normalizers — give every card a single `kind` the game engine branches on.
function wrapScavenger(c) {
  return c && { kind: 'scavenger', id: c.id, name: c.name, find: c.find, check: c.check, tier: c.tier };
}
function wrapSpecial(s) {
  return { kind: s.type, id: s.id, name: s.name, text: s.text, minutes: s.minutes, amount: s.amount };
}
function wrapConstraint(c) {
  return { kind: 'constraint', id: c.id, ctype: c.ctype, name: c.name, find: c.find, mins: c.mins };
}
const pickSpecial = (rnd = Math.random) => wrapSpecial(SPECIAL[Math.floor(rnd() * SPECIAL.length)]);
const pickConstraint = (rnd = Math.random) => wrapConstraint(CONSTRAINT[Math.floor(rnd() * CONSTRAINT.length)]);

// Draw the next card the hider plays. When the AI checker is on and scavengers
// are enabled: ~65% scavenger, ~15% constraint, ~20% time/coin — scavenger-heavy
// as agreed, with constraints sprinkled in. When the AI is off (no scavengers):
// split constraint / time-coin so the deck still bites.
function drawCard({ scavengerIds, aiEnabled, forceScavenger = false, rnd = Math.random }) {
  const canScav = aiEnabled && (scavengerIds ? scavengerIds.length : allScavengerIds().length) > 0;
  if (canScav && forceScavenger) {
    const c = wrapScavenger(pickScavenger(scavengerIds, rnd));
    if (c) return c;
  }
  const roll = rnd();
  if (canScav) {
    if (roll < 0.65) { const c = wrapScavenger(pickScavenger(scavengerIds, rnd)); if (c) return c; }
    if (roll < 0.80) return pickConstraint(rnd);
    return pickSpecial(rnd);
  }
  return roll < 0.5 ? pickConstraint(rnd) : pickSpecial(rnd);
}

module.exports = {
  SCAVENGER, SPECIAL, CONSTRAINT,
  allScavengerIds, scavengerById, pickScavenger,
  wrapScavenger, wrapSpecial, wrapConstraint, pickSpecial, pickConstraint,
  drawCard,
};
