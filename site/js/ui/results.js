// Rendering of the results: summary line, category filters and place cards.

import { categoryById } from '../core/categories.js';
import { haversine } from '../core/geo.js';
import { formatDuration, durationMinutes, formatCount, formatRating } from '../core/format.js';
import { fairnessLevel, fairTrips } from '../core/ranking.js';
import { wazeUrl, googleMapsUrl } from './links.js';
import { categoryRoundel } from './category-icons.js';

/** Line icons for the two ways of getting there (the same as in the form). */
const MODE_ICON = {
  car: '<path d="M4.5 16.5v-4.2L6.6 7h10.8l2.1 5.3v4.2M4.5 16.5h15M4.5 12.3h15M6.5 16.5v2M17.5 16.5v2" /><circle cx="8" cy="14.4" r=".6" /><circle cx="16" cy="14.4" r=".6" />',
  transit:
    '<rect x="5.5" y="3.5" width="13" height="14" rx="2.5" /><path d="M5.5 11h13M8.5 17.5v2.5M15.5 17.5v2.5" /><circle cx="8.6" cy="14.3" r=".6" /><circle cx="15.4" cy="14.3" r=".6" />',
};

function modeIcon(mode) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'mode-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.dataset.mode = mode;
  svg.innerHTML = MODE_ICON[mode];
  return svg;
}
/** Google bills every photo shown, so only the first few places of a search get one. */
export const MAX_PHOTOS = 3;
const MODE_TITLE = { car: 'ברכב', transit: 'בתחבורה ציבורית' };
/** The starting points' letters, in order: א and ב, then a group's extra ones. */
export const SIDE_LETTERS = ['א', 'ב', 'ג', 'ד', 'ה'];
/** Each starting point's badge colour: א's blue, ב's orange, ink for the rest. */
export const sideClass = (i) => (i === 0 ? 'side-a' : i === 1 ? 'side-b' : 'side-extra');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/**
 * The town the midpoint is in, guessed from the places' addresses ("רחוב 5, חדרה"):
 * the most common last part among the first `sample` places, if it appears at least twice.
 */
export function guessAreaName(places, sample = 10) {
  const counts = new Map();
  for (const p of places.slice(0, sample)) {
    const parts = (p.address || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const town = parts[parts.length - 1];
    if (/\d/.test(town) || town === 'ישראל' || town === 'Israel') continue;
    counts.set(town, (counts.get(town) || 0) + 1);
  }
  let best = null;
  for (const [town, n] of counts) if (n >= 2 && (!best || n > best[1])) best = [town, n];
  return best ? best[0] : null;
}

/** "נקודת האמצע נמצאת באזור חדרה, בערך 34 דק׳ נסיעה מכל צד." */
/** How the list is sorted, by what the user said matters more. */
const ORDER_TEXT = {
  equal: 'מסודרים קודם לפי כמה זמן הנסיעה שווה לשני הצדדים.',
  balanced: 'מסודרים לפי כמה הם מאוזנים וקרובים לשני הצדדים.',
  gap: 'מסודרים בעיקר לפי כמה הם קרובים, גם אם יש פער בין הצדדים.',
};
/** …for three or more starting points. */
const GROUP_ORDER_TEXT = {
  equal: 'מסודרים קודם לפי כמה זמן הנסיעה שווה לשניים שהכי רחוקים זה מזה.',
  balanced: 'מסודרים לפי כמה הם מאוזנים וקרובים לכולם.',
  gap: 'מסודרים בעיקר לפי כמה הם קרובים, גם אם יש פער בין זמני הנסיעה.',
};

export function renderSummary(container, result) {
  container.replaceChildren();
  // Only claim an equal time when it was measured on both sides, not guessed.
  const time = result.balance?.reliable ? result.balance.time : null;
  // By the places nearest the middle, whatever the list is sorted by.
  const fromMiddle = (p) => haversine(result.midpoint, p);
  const area = guessAreaName([...result.places].sort((x, y) => fromMiddle(x) - fromMiddle(y)));
  if (result.group) {
    // Only the two who are farthest apart travel about the same: say how long the longest trip is.
    if (area) container.append('נקודת האמצע נמצאת באזור ', el('strong', null, area), '. ');
    if (Number.isFinite(time)) {
      container.append(`הנסיעה הארוכה ביותר ${area ? 'אליה' : 'לנקודת האמצע'}: בערך `, el('strong', null, formatDuration(time)), '. ');
    }
  } else if (area || Number.isFinite(time)) {
    container.append('נקודת האמצע נמצאת ');
    if (area) {
      container.append('באזור ', el('strong', null, area));
      container.append(Number.isFinite(time) ? ', ' : '. ');
    }
    if (Number.isFinite(time)) {
      container.append('בערך ', el('strong', null, formatDuration(time)), ' נסיעה מכל צד. ');
    }
  }
  const order = result.group ? GROUP_ORDER_TEXT : ORDER_TEXT;
  const n = result.places.length;
  // One place has no order to speak of.
  container.append(n > 1 ? `מצאנו ${formatCount(n)} מקומות, ${order[result.priority] || order.balanced}` : n ? 'מצאנו מקום אחד.' : '');
}

/**
 * Category filter chips with counts. `active` is a category id or 'all'.
 * Calls onChange(id) when a chip is pressed.
 */
export function renderFilters(container, places, active, onChange) {
  const counts = new Map();
  for (const p of places) counts.set(p.category, (counts.get(p.category) || 0) + 1);
  // Rebuilding the chips would drop keyboard focus to <body>; put it back.
  const focused = container.contains(document.activeElement) ? document.activeElement.dataset.filter : null;
  container.replaceChildren();
  if (counts.size < 2) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const make = (id, label, count) => {
    const b = el('button', 'filter-chip');
    b.type = 'button';
    b.dataset.filter = id;
    b.setAttribute('aria-pressed', String(active === id));
    if (id !== 'all') b.append(categoryRoundel(id, 'roundel roundel-sm'));
    b.append(label, ' ', el('span', 'count', `(${formatCount(count)})`));
    b.addEventListener('click', () => onChange(id));
    return b;
  };
  container.append(make('all', 'הכל', places.length));
  for (const [id, count] of counts) {
    const cat = categoryById(id);
    container.append(make(id, cat ? cat.label : id, count));
  }
  if (focused) [...container.children].find((b) => b.dataset.filter === focused)?.focus();
}

/**
 * How fair a place is, said as the difference itself: "7 דק׳ יותר מתל אביב". By the
 * minutes the card shows above it, so it is always what they come to.
 */
export function fairnessText(place, labels) {
  if (place.times) return groupFairnessText(place, labels?.all);
  const level = fairnessLevel(place.timeA, place.timeB);
  const [a, b] = [place.timeA, place.timeB].map(durationMinutes);
  if (a === b) return { level, text: 'אותו זמן נסיעה משני הצדדים' };
  const aLonger = a > b;
  const from = aLonger ? labels?.a : labels?.b;
  const longer = from ? `מ${from}` : `לצד ${aLonger ? 'א׳' : 'ב׳'}`;
  return { level, text: `${formatDuration(Math.abs(a - b) * 60)} יותר ${longer}` };
}

/**
 * "מחיפה", or "מנקודה ג׳" for a starting point with no name. For sentences, so an
 * address loses its own comma: "מהרצל 12 חיפה".
 */
const fromPoint = (labels, i) => (labels?.[i] ? `מ${labels[i].replace(/,\s+/g, ' ')}` : `מנקודה ${SIDE_LETTERS[i]}׳`);

/**
 * Why there are no places. `cutOff`: a group's starting points with no road to the
 * rest (core/group.js), when that's why: other kinds of places wouldn't help.
 */
function emptyText(cutOff, labels) {
  if (!cutOff?.length) return 'לא מצאנו מקומות מתאימים, גם אחרי שהרחבנו את החיפוש סביב האמצע. אפשר לבחור עוד סוגי מקומות, או לכבות סינון אם הוא פעיל.';
  const from = [...new Set(cutOff.map((i) => fromPoint(labels, i)))].join(' ו');
  return `לא מצאנו דרך ${from} לשאר נקודות היציאה, אז אין מקום שכולם יכולים להגיע אליו. ${cutOff.length > 1 ? 'כדאי לבדוק שאלה הכתובות הנכונות.' : 'כדאי לבדוק שזו הכתובת הנכונה.'}`;
}

/** Trips this close (in the minutes shown) are said to take the same time. */
const SAME_TIME_MIN = 1;
/** From this many names on, "everyone else" says it better. */
const MANY_NAMES = 3;

/**
 * For a group, said of the two who are farthest apart: "אותו זמן מירושלים ומירוחם,
 * ומנטע פחות", or "12 דק׳ יותר מירושלים מאשר מירוחם, ומנטע פחות". Whoever's trip is as
 * long as the longest is named with it, and as short as the shorter one's, with that;
 * "less" is less than all of those. (Someone in between isn't mentioned: the card has
 * everyone's times.)
 */
export function groupFairnessText({ times, pair }, labels = []) {
  const exact = fairTrips(times, pair);
  const level = fairnessLevel(exact.longer, exact.shorter);
  // By the minutes the card shows, so the line never says otherwise.
  const shown = times.map(durationMinutes);
  const { longer, shorter } = fairTrips(shown, pair);
  const same = longer - shorter <= SAME_TIME_MIN;
  const difference = formatDuration((longer - shorter) * 60);
  const groupOf = (t) => {
    if (t < shorter) return 'less';
    if (same || t === longer) return 'long';
    return t === shorter ? 'short' : 'between';
  };
  const groups = { long: [], short: [], less: [], between: [] };
  shown.forEach((t, i) => groups[groupOf(t)].push(i));
  const { long, short, less, between } = groups;
  if (long.length === times.length) return { level, text: 'אותו זמן נסיעה לכולם' };

  /** "מחיפה, מתל אביב ומירושלים": a name two of them share is said once, or with its letter when that wouldn't do. */
  const names = (sides) => {
    // Their trips differ, or they are all there is to compare.
    const apart = (i, k) => !sides.includes(k) || (same && sides.every((side) => labels[side] === labels[i]));
    const from = sides.map((i) => {
      const shared = labels[i] && labels.some((label, k) => k !== i && label === labels[i] && apart(i, k));
      return fromPoint(labels, i) + (shared ? ` (${SIDE_LETTERS[i]}׳)` : '');
    });
    const each = from.filter((name, k) => from.indexOf(name) === k);
    return each.length > 1 ? `${each.slice(0, -1).join(', ')} ו${each[each.length - 1]}` : each[0];
  };
  let text;
  if (same) {
    if (long.length >= MANY_NAMES && less.length === 1) return { level, text: `אותו זמן מכולם, רק ${names(less)} פחות` };
    text = `אותו זמן ${names(long)}`;
  } else {
    const nobodyElse = !less.length && !between.length;
    if (nobodyElse && long.length >= MANY_NAMES) return { level, text: `${difference} פחות ${names(short)} מאשר מכל השאר` };
    text = `${difference} יותר ${names(long)} מאשר ${nobodyElse && short.length >= MANY_NAMES ? 'מכל השאר' : names(short)}`;
  }
  if (less.length) text += less.length > 1 && !between.length ? ', ומהשאר פחות' : `, ו${names(less)} פחות`;
  return { level, text };
}

/**
 * A group's times, each after its starting point's letter: in a row in the list,
 * one under the other (with where from) on the picked place.
 */
function fillGroupTimes(box, place, { modes = [], labels = [] }) {
  box.classList.add('is-group');
  const showModes = new Set(modes).size > 1;
  box.replaceChildren(
    ...place.times.map((seconds, i) => {
      const mode = modes[i] || 'car';
      const time = el('span', 'time group-time');
      time.dataset.mode = mode;
      const badge = el('span', `side-badge ${sideClass(i)}`, SIDE_LETTERS[i]);
      badge.setAttribute('aria-hidden', 'true');
      const from = el('span', 'time-from', labels[i] ? `מ${labels[i]}` : '');
      from.setAttribute('aria-hidden', 'true');
      const value = el('span', 'time-value');
      value.append(...(showModes ? [modeIcon(mode)] : []), formatDuration(seconds));
      time.append(badge, el('span', 'time-who sr-only', `מנקודה ${SIDE_LETTERS[i]}׳ ${MODE_TITLE[mode]}: `), from, value);
      return time;
    }),
  );
}

/** A drawn star for ratings, in the icons' stroke. */
function starIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'star');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z" />';
  return svg;
}

/**
 * One more detail on a place's line ("בית קפה · פתוח עכשיו"). The dot before it is its
 * own: it goes wherever the detail goes (a row hides the address until it's picked),
 * so no row ends in a dot, and screen readers skip it. An empty detail adds nothing.
 */
export function addMeta(meta, node) {
  if (!node?.textContent.trim()) return;
  if (meta.childElementCount) {
    const dot = el('span', 'meta-sep', '·');
    dot.setAttribute('aria-hidden', 'true');
    node.prepend(dot);
  }
  meta.append(node);
}

function openText(place) {
  if (place.openNow === true) return el('span', 'open', 'פתוח עכשיו');
  if (place.openNow === false) return el('span', 'closed', 'סגור עכשיו');
  return null;
}

/**
 * Render place cards. `places` are ranked results (with timeA/timeB, or a
 * group's `times`); `numbering` maps place id → the number shown on its map
 * marker; `photoIds` are the places allowed to show a photo (default: the
 * first MAX_PHOTOS). For a group, `modes` and `labels.all` list every
 * starting point's mode and name, in order, and `cutOff` lists those with no road
 * to the rest, if that's why there are no places.
 */
export function renderPlaces(list, template, places, { modeA, modeB, modes, labels, cutOff, numbering, photoIds, showOpenState, onSelect, onShare }) {
  list.replaceChildren();
  if (!places.length) {
    list.append(el('li', 'empty-results', emptyText(cutOff, labels?.all)));
    return;
  }
  places.forEach((place, index) => {
    const node = template.content.firstElementChild.cloneNode(true);
    node.dataset.placeId = place.id;
    node.dataset.category = place.category;
    const cat = categoryById(place.category);
    node.querySelector('.place-station').prepend(categoryRoundel(place.category));

    const number = numbering.get(place.id) ?? '';
    node.querySelector('.place-rank').textContent = number;
    node.querySelector('.place-number').textContent = number ? `מקום ${number} במפה: ` : '';
    const photo = node.querySelector('.place-photo');
    const withPhoto = place.photoUrl && (photoIds ? photoIds.has(place.id) : index < MAX_PHOTOS);
    if (withPhoto) {
      const img = el('img');
      img.src = place.photoUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      photo.append(img);
    }
    node.querySelector('.place-name').textContent = place.name;

    const meta = node.querySelector('.place-meta');
    addMeta(meta, el('span', null, place.typeLabel || cat?.singular || ''));
    if (Number.isFinite(place.rating) && place.rating > 0) {
      const rating = el('span', 'rating', formatRating(place.rating));
      rating.append(starIcon());
      if (place.ratingCount) rating.append(` (${formatCount(place.ratingCount)})`);
      addMeta(meta, rating);
    }
    if (showOpenState) addMeta(meta, openText(place));
    if (place.closedOnShabbat === true && (place.category === 'cafe' || place.category === 'food')) {
      addMeta(meta, el('span', 'shabbat', 'סגור בשבת'));
    }
    if (place.address) addMeta(meta, el('span', 'address', place.address));

    // The א/ב badges and mode icons are visual; screen readers get the words.
    // A mode icon only says something when the two sides travel differently.
    const showModes = modeA !== modeB;
    const fillTime = (selector, sideName, from, mode, seconds) => {
      const box = node.querySelector(selector);
      box.dataset.mode = mode;
      box.querySelector('.time-who').textContent = `מנקודה ${sideName} ${MODE_TITLE[mode]}: `;
      box.querySelector('.time-from').textContent = from ? `מ${from}` : '';
      box.querySelector('.time-value').replaceChildren(...(showModes ? [modeIcon(mode)] : []), formatDuration(seconds));
    };
    if (place.times) {
      // Three or more starting points: no א–ב line, everyone's time after their letter.
      fillGroupTimes(node.querySelector('.place-times'), place, { modes, labels: labels?.all });
    } else {
      fillTime('.time-a', 'א׳', labels?.a, modeA, place.timeA);
      fillTime('.time-b', 'ב׳', labels?.b, modeB, place.timeB);
      // The station sits on the place's own א–ב line where the trip splits: nearer the side that travels less.
      const total = place.timeA + place.timeB;
      node.querySelector('.place-line').style.setProperty('--split', `${total > 0 ? (place.timeA / total) * 100 : 50}%`);
    }
    const fairness = fairnessText(place, labels);
    const fairEl = node.querySelector('.fairness');
    fairEl.dataset.level = fairness.level;
    fairEl.textContent = fairness.text;

    const waze = node.querySelector('.waze');
    waze.href = wazeUrl(place);
    waze.setAttribute('aria-label', `ניווט ב-Waze אל ${place.name}`);
    const gmaps = node.querySelector('.gmaps');
    gmaps.href = googleMapsUrl(place);
    gmaps.setAttribute('aria-label', `פתיחה ב-Google Maps: ${place.name}`);
    const share = node.querySelector('.share-place');
    share.setAttribute('aria-label', `שיתוף ${place.name}`);
    share.addEventListener('click', () => onShare(place));

    if (withPhoto && place.photoCredit?.name) {
      // Google asks for the photographer's name wherever the photo shows (the picked place).
      const credit = el('p', 'photo-credit', 'צילום: ');
      if (place.photoCredit.uri) {
        const link = el('a', null, place.photoCredit.name);
        link.href = place.photoCredit.uri;
        link.target = '_blank';
        link.rel = 'noopener';
        credit.append(link);
      } else {
        credit.append(place.photoCredit.name);
      }
      node.querySelector('.place-actions').before(credit);
    }
    dropPhotoOnError(node);

    node.querySelector('.place-main').addEventListener('click', () => onSelect(place, { from: 'list' }));
    list.append(node);
  });
}

/**
 * A card's photo that fails to load (e.g. the day's photo quota is used up) goes,
 * with its credit: no picture, the box hides. Also for a copy of a card, as
 * cloneNode doesn't copy listeners.
 */
export function dropPhotoOnError(card) {
  const img = card.querySelector('.place-photo img');
  img?.addEventListener('error', () => {
    img.remove();
    card.querySelector('.photo-credit')?.remove();
  });
}

/** Mark one card as active and (optionally) scroll it into view. */
export function setActiveCard(list, placeId, { scroll = false } = {}) {
  for (const card of list.querySelectorAll('.place-card')) {
    const active = card.dataset.placeId === placeId;
    card.classList.toggle('is-active', active);
    if (active && scroll) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}
