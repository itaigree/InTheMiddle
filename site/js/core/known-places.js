// Addresses found before on this device, by the text that found them: the same text
// is found again without asking a service, and while the free search service is down
// the addresses that match are still suggested. Only text typed or picked in the form
// (never the device's own location), kept in this browser alone, for KEEP_MS.

const STORAGE_KEY = 'inthemiddle.places';
const MAX_KEPT = 50;
const KEEP_MS = 30 * 24 * 3600 * 1000;

/** The text as compared: spaces and letter case don't matter, nor which quote marks ("ת"א" / "ת״א"). */
export function normalizeText(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[״“”]/g, '"')
    .replace(/[׳‘’`]/g, "'")
    .toLowerCase();
}

/** The places kept, most recent first, without the ones past KEEP_MS. */
function load() {
  try {
    const list = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    return list.filter((e) => e && typeof e.k === 'string' && Number.isFinite(e.lat) && Number.isFinite(e.lng) && now - e.t < KEEP_MS);
  } catch {
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Storage full or off (private mode): addresses just aren't remembered.
  }
}

/** Remember that `text` is at {lat, lng} (newest first; the oldest go past MAX_KEPT). */
export function rememberPlace(text, { lat, lng }) {
  const k = normalizeText(text);
  if (!k || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const entry = { k, label: String(text).trim().replace(/\s+/g, ' '), lat, lng, t: Date.now() };
  save([entry, ...load().filter((e) => e.k !== k)].slice(0, MAX_KEPT));
}

/** Where `text` was found before: {lat, lng}, or null. */
export function recallPlace(text) {
  const k = normalizeText(text);
  const hit = k && load().find((e) => e.k === k);
  return hit ? { lat: hit.lat, lng: hit.lng } : null;
}

/** The places kept whose text contains `query`, most recent first: [{label, lat, lng}]. */
export function recallMatching(query, limit = 6) {
  const q = normalizeText(query);
  if (!q) return [];
  return load()
    .filter((e) => e.k.includes(q))
    .slice(0, limit)
    .map(({ label, lat, lng }) => ({ label, lat, lng }));
}
