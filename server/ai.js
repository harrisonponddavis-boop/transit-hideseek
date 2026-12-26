// Expert Mode's AI curse-checker: Claude vision judges whether a seeker's
// Street View screenshot shows the thing a scavenger curse asked for.
//
// Optional, like every other key here: without ANTHROPIC_API_KEY the checker
// is disabled and scavenger curses simply aren't dealt.
const KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const VERSION = process.env.ANTHROPIC_VERSION || '2026-10-21';

const enabled = !!KEY;

// Judge a scavenger photo. `find` is what the seeker was told; `check` is the
// thing to look for. Returns { pass, reason } or { error }.
async function checkScavenger(imageDataUrl, find, check) {
  if (!KEY) return { error: 'The AI checker is not configured on this server' };
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(imageDataUrl || '');
  if (!m) return { error: 'That image could not be read' };
  const [, mediaType, data] = m;

  const prompt =
    `This is a Google Street View screenshot from an in-game scavenger hunt. ` +
    `The player was asked to find: "${find}". ` +
    `Looking at the image, does it plausibly show ${check}? ` +
    `Be generous: if it reasonably appears anywhere in the frame — even small, partial, or in the distance — count it as found. ` +
    `Only fail it if the thing clearly isn't there. ` +
    `Respond with ONLY compact JSON, no prose: {"pass": true or false, "reason": "<=10 words"}.`;

  const body = {
    model: MODEL,
    max_tokens: 1024,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
        { type: 'text', text: prompt },
      ],
    }],
  };

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': VERSION,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      console.error(`[ai] ${res.status} :: ${t.slice(0, 300)}`);
      return { error: `AI checker error (${res.status})` };
    }
    const j = await res.json();
    const text = (j.content || []).map((c) => c.text || '').join('').trim();
    console.log(`[ai] stop=${j.stop_reason} text=${JSON.stringify(text).slice(0, 300)}`);
    const jm = /\{[\s\S]*\}/.exec(text);
    if (!jm) return { pass: false, reason: `AI said: ${text.slice(0, 80) || '(empty)'}` };
    let parsed;
    try { parsed = JSON.parse(jm[0]); } catch { return { pass: false, reason: `AI said: ${text.slice(0, 80)}` }; }
    return { pass: !!parsed.pass, reason: String(parsed.reason || '').slice(0, 80) };
  } catch (e) {
    console.error('[ai] fetch threw:', e.message);
    return { error: 'The AI checker failed — try again' };
  }
}

module.exports = { enabled, MODEL, checkScavenger };
