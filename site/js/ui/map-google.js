// Map view on Google Maps (used in Google mode – Google's terms require Google
// place/route content to be shown on a Google map). Same interface as map-leaflet.js.

import { categoryIconMarkup } from './category-icons.js';
import { splitAtNearest } from '../core/geo.js';

const PIN_SIZE = 30;
// Zooming in on a place shows its streets, and what else is around it.
const PLACE_ZOOM = 15;
// The overview's frame never shrinks below this (px), however far in the big map is.
const MIN_FRAME = 16;
// Room above a place for its pin and name bubble (px).
const BUBBLE_ROOM = 100;

function cssVar(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/**
 * Marker content whose bottom-center is the tip of the pin, because Advanced
 * Markers anchor their content at the bottom-center.
 */
/** The starting points' letters, and their pins' and dots' colour classes: א, ב, then a group's extra ones. */
const LETTERS = ['א', 'ב', 'ג', 'ד', 'ה'];
const sideKind = (i) => (i === 0 ? 'a' : i === 1 ? 'b' : 'extra');

function pinContent(className, text, size = PIN_SIZE) {
  const tip = Math.round(size / 2 + size / Math.SQRT2);
  const wrap = document.createElement('div');
  wrap.style.cssText = `width:${size}px;height:${tip}px;position:relative;`;
  const pin = document.createElement('div');
  pin.className = `pin ${className}`;
  pin.style.cssText = `width:${size}px;height:${size}px;position:absolute;top:0;left:0;`;
  const label = document.createElement('span');
  label.textContent = text;
  pin.append(label);
  wrap.append(pin);
  return wrap;
}

/** A place: a station in its category's colour, centered on its position, with its number. */
function stationContent(category, number, active) {
  const size = active ? 40 : 32;
  const wrap = document.createElement('div');
  wrap.style.cssText = `width:${size}px;height:${size / 2}px;position:relative;`;
  const pin = document.createElement('div');
  pin.className = `pin pin-place${active ? ' is-active' : ''}`;
  pin.dataset.category = category;
  pin.style.cssText = `width:${size}px;height:${size}px;position:absolute;top:0;left:0;`;
  pin.innerHTML = categoryIconMarkup(category);
  const label = document.createElement('span');
  label.textContent = String(number);
  pin.append(label);
  wrap.append(pin);
  return wrap;
}

/** Midpoint dot, centered on its position. */
function midContent() {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'width:18px;height:9px;position:relative;';
  const dot = document.createElement('div');
  dot.className = 'pin pin-mid';
  dot.style.cssText = 'position:absolute;top:0;left:0;';
  wrap.append(dot);
  return wrap;
}

/** A round dot centered on its position (the overview's markers). */
function dotContent(className, size) {
  const wrap = document.createElement('div');
  wrap.style.cssText = `width:${size}px;height:${size / 2}px;position:relative;`;
  const dot = document.createElement('div');
  dot.className = `dot ${className}`;
  dot.style.cssText = `width:${size}px;height:${size}px;position:absolute;top:0;left:0;`;
  wrap.append(dot);
  return wrap;
}

/**
 * How far (px) to put a zoomed-in place below the middle of the map, so its
 * name bubble doesn't run under the overview on a short map. When that isn't
 * room enough, also how far to its left: the middle of what the overview leaves.
 */
function overviewClearance(overview, { width, height }) {
  if (!overview) return { down: 0, left: 0 };
  const wasHidden = overview.hidden;
  overview.hidden = false; // measured in the same task, so never painted
  const bottom = overview.offsetTop + overview.offsetHeight;
  const room = width - overview.offsetLeft;
  overview.hidden = wasHidden;
  const down = Math.max(0, bottom + BUBBLE_ROOM - height / 2);
  return down > height / 4 ? { down: height / 4, left: room / 2 } : { down, left: 0 };
}

const hasError = (el) => !!el.querySelector('.gm-err-container, .gm-err-content');

/**
 * @param {HTMLElement} container
 * @param {{mapId?: string, onError?: (reason: 'auth'|'quota') => void, overview?: HTMLElement}} options
 */
export async function createGoogleMapView(container, { mapId, onError, isCancelled = () => false, overview } = {}) {
  const [{ Map: GoogleMap, Polyline, Circle, Rectangle, InfoWindow }, { AdvancedMarkerElement }, { LatLngBounds, Point }] = await Promise.all([
    google.maps.importLibrary('maps'),
    google.maps.importLibrary('marker'),
    google.maps.importLibrary('core'),
  ]);

  // Too late (the app has moved on to another map): don't touch the container.
  if (isCancelled()) throw new Error('Google map creation cancelled');
  container.replaceChildren();
  const map = new GoogleMap(container, {
    center: { lat: 31.8, lng: 35.0 },
    zoom: 8,
    mapId: mapId || 'DEMO_MAP_ID',
    colorScheme: 'FOLLOW_SYSTEM',
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: false,
  });

  // Over-quota / key errors on the map itself don't throw; Google replaces the map
  // with an error overlay. Watch for it so the app can switch to the free maps.
  let reported = false;
  const observer = new MutationObserver(() => {
    if (!reported && hasError(container)) {
      reported = true;
      observer.disconnect();
      onError?.(window.__inthemiddleGoogleAuthFailed ? 'auth' : 'quota');
    }
  });
  observer.observe(container, { childList: true, subtree: true });

  const info = new InfoWindow({ headerDisabled: true });
  let searchOverlays = [];
  let routeLines = [];
  let legs = [];
  let placeMarkers = new Map();
  let activeId = null;
  let search = null;
  let places = [];
  let wholeBounds = null; // the starting points and the places

  function clear(list) {
    for (const o of list) {
      if ('setMap' in o) o.setMap(null);
      else o.map = null;
    }
  }

  /**
   * The picked place's legs: straight, from א in its blue and on to ב in its orange;
   * the route dims under them. A group: a leg from everyone, each in its colour.
   */
  function drawLegs(place) {
    clear(legs);
    legs = [];
    for (const line of routeLines) line.setOptions({ strokeOpacity: place ? 0.3 : 0.85 });
    if (!place || !search) return;
    const dot = { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 2 };
    const leg = (from, to, name, fallback) =>
      new Polyline({ map, path: [from, to], strokeColor: cssVar(name, fallback), strokeOpacity: 0, strokeWeight: 4, clickable: false, icons: [{ icon: dot, offset: '0', repeat: '10px' }] });
    const [a, b, ...more] = search.points;
    legs = [
      leg({ lat: a.lat, lng: a.lng }, place, '--side-a', '#2459ff'),
      leg(place, { lat: b.lat, lng: b.lng }, '--side-b', '#ff6512'),
      ...more.map((p) => leg({ lat: p.lat, lng: p.lng }, place, '--mid', '#11161b')),
    ];
  }

  function marker(position, content, { title, zIndex, clickable = false, on = map } = {}) {
    return new AdvancedMarkerElement({ map: on, position, content, title, zIndex, gmpClickable: clickable });
  }

  const containsAll = (view) => view.contains(wholeBounds.getNorthEast()) && view.contains(wholeBounds.getSouthWest());

  function showAll() {
    if (wholeBounds) map.fitBounds(wholeBounds, 48);
  }

  // The small map in the corner: the whole search zoomed out, with a frame around
  // what the big map shows. It's there while the big map is zoomed in past the
  // search, and tapping it zooms back out. Made on first use: every Google map
  // is a billed map load, so a search that never zooms in costs nothing more.
  const overviewMap = overview?.querySelector('.overview-map');
  const listeners = new AbortController();
  const mapListeners = [];
  let mini = null;
  let miniItems = [];
  let frame = null;
  let miniStale = true;

  function drawMini() {
    clear(miniItems);
    miniItems = [];
    const color = cssVar('--mid', '#161616');
    const dot = (p, className, size, zIndex = 0) =>
      miniItems.push(marker({ lat: p.lat, lng: p.lng }, dotContent(className, size), { on: mini, zIndex }));
    if (search.route?.length >= 2) {
      miniItems.push(
        new Polyline({ map: mini, path: search.route, strokeColor: cssVar('--route', '#161616'), strokeOpacity: 0.5, strokeWeight: 2, clickable: false }),
      );
    }
    dot(search.midpoint, 'dot-mid', 8, 1);
    for (const p of places) if (p.id !== activeId) dot(p, 'dot-place', 6, 2);
    const active = places.find((p) => p.id === activeId);
    if (active) dot(active, 'dot-place is-active', 10, 3);
    search.points.forEach((p, i) => dot(p, `dot-${sideKind(i)}`, 10, 4));
    frame = new Rectangle({
      map: mini,
      bounds: map.getBounds(),
      strokeColor: color,
      strokeOpacity: 0.9,
      strokeWeight: 1.5,
      fillColor: color,
      fillOpacity: 0.1,
      clickable: false,
    });
    miniItems.push(frame);
    miniStale = false;
  }

  /** The frame follows the big map (and stays big enough to see). */
  function moveFrame() {
    const view = map.getBounds();
    if (!frame || !view || overview.hidden) return;
    const projection = mini.getProjection?.();
    const zoom = mini.getZoom?.();
    if (!projection || zoom == null) return frame.setBounds(view);
    const scale = 2 ** zoom;
    const ne = projection.fromLatLngToPoint(view.getNorthEast());
    const sw = projection.fromLatLngToPoint(view.getSouthWest());
    // World coordinates: y grows southward.
    const [x, y] = [(ne.x + sw.x) / 2, (ne.y + sw.y) / 2];
    const halfWidth = Math.max(ne.x - sw.x, MIN_FRAME / scale) / 2;
    const halfHeight = Math.max(sw.y - ne.y, MIN_FRAME / scale) / 2;
    const corner = (dx, dy) => projection.fromPointToLatLng(new Point(x + dx, y + dy));
    frame.setBounds(new LatLngBounds(corner(-halfWidth, halfHeight), corner(halfWidth, -halfHeight)));
  }

  function updateOverview() {
    if (!overview) return;
    const view = map.getBounds();
    const zoomedIn = !!wholeBounds && !!view && !containsAll(view) && !(mini && hasError(overviewMap));
    if (!zoomedIn) {
      if (mini) overview.hidden = true;
      return;
    }
    overview.hidden = false;
    if (!mini) {
      mini = new GoogleMap(overviewMap, {
        center: view.getCenter?.() ?? { lat: 31.8, lng: 35.0 },
        zoom: 8,
        mapId: mapId || 'DEMO_MAP_ID',
        colorScheme: 'FOLLOW_SYSTEM',
        disableDefaultUI: true,
        gestureHandling: 'none',
        keyboardShortcuts: false,
        clickableIcons: false,
      });
      // Its zoom settles after fitting: then the frame's size can be worked out.
      mapListeners.push(mini.addListener('idle', moveFrame));
      overview.querySelector('.overview-button').addEventListener('click', showAll, { signal: listeners.signal });
    }
    // The whole search, and the big map's view if it wandered off it.
    const bounds = new LatLngBounds(wholeBounds.getSouthWest(), wholeBounds.getNorthEast());
    bounds.extend(view.getNorthEast());
    bounds.extend(view.getSouthWest());
    mini.fitBounds(bounds, 10);
    if (miniStale) drawMini();
    moveFrame();
  }

  if (overview) {
    mapListeners.push(map.addListener('bounds_changed', moveFrame), map.addListener('idle', updateOverview));
  }

  function setPlaceIcon(id, active) {
    const entry = placeMarkers.get(id);
    if (!entry) return;
    entry.marker.content = stationContent(entry.category, entry.number, active);
    entry.marker.zIndex = active ? 1000 : entry.number;
  }

  function popup(entry, name) {
    const el = document.createElement('div');
    el.className = 'map-popup';
    el.dir = 'rtl';
    const strong = document.createElement('strong');
    strong.textContent = name;
    el.append(strong);
    info.setContent(el);
    info.open({ map, anchor: entry.marker, shouldFocus: false });
  }

  // Resolves when the first tiles have loaded, i.e. Google accepted the key.
  const loaded = new Promise((resolve) => {
    const listener = map.addListener('tilesloaded', () => {
      listener.remove();
      resolve();
    });
  });

  return {
    kind: 'google',
    loaded,

    /** `points`: a group's starting points, in order (two people: `a` and `b`). */
    showSearch({ a, b, points = [a, b], route, midpoint, radius, cutOff }) {
      clear(searchOverlays);
      clear([...placeMarkers.values()].map((e) => e.marker));
      placeMarkers = new Map();
      activeId = null;
      search = { points, route, midpoint };
      places = [];
      miniStale = true;
      info.close();
      const color = cssVar('--mid', '#161616');
      searchOverlays = [];
      clear(legs);
      legs = [];
      routeLines = [];
      if (route?.length >= 2) {
        // The line itself: א's half in its blue, ב's half in its orange, meeting at the middle.
        routeLines = splitAtNearest(route, points[0], midpoint).map((path, i) => {
          const strokeColor = cssVar(i ? '--side-b' : '--side-a', i ? '#ff6512' : '#2459ff');
          return new Polyline({ map, path, strokeColor, strokeOpacity: 0.85, strokeWeight: 5, clickable: false });
        });
        searchOverlays.push(...routeLines);
      }
      searchOverlays.push(
        // No road between them: no middle, and nothing was searched around it.
        ...(cutOff
          ? []
          : [
              new Circle({
                map,
                center: midpoint,
                radius,
                strokeColor: color,
                strokeOpacity: 0.7,
                strokeWeight: 1.5,
                fillColor: color,
                fillOpacity: 0.06,
                clickable: false,
              }),
              // Places gather around the middle: its station stays above theirs (below only the picked one).
              marker(midpoint, midContent(), { title: 'נקודת האמצע', zIndex: 900 }),
            ]),
        ...points.map((p, i) => marker({ lat: p.lat, lng: p.lng }, pinContent(`pin-${sideKind(i)}`, LETTERS[i]), { title: p.label, zIndex: 2000 })),
      );
      wholeBounds = new LatLngBounds();
      for (const p of points) wholeBounds.extend({ lat: p.lat, lng: p.lng });
      map.fitBounds(wholeBounds, 48);
    },

    showPlaces(list, { numbering, onSelect }) {
      drawLegs(null);
      clear([...placeMarkers.values()].map((e) => e.marker));
      placeMarkers = new Map();
      activeId = null;
      places = list;
      miniStale = true;
      info.close();
      for (const place of list) {
        const number = numbering.get(place.id);
        const entry = { number, category: place.category, marker: null };
        entry.marker = marker({ lat: place.lat, lng: place.lng }, stationContent(place.category, number, false), {
          title: place.name,
          zIndex: number,
          clickable: true,
        });
        entry.marker.addEventListener('gmp-click', () => onSelect(place, { from: 'map' }));
        entry.name = place.name;
        entry.position = { lat: place.lat, lng: place.lng };
        placeMarkers.set(place.id, entry);
      }
      if (search) {
        wholeBounds = new LatLngBounds();
        for (const p of search.points) wholeBounds.extend({ lat: p.lat, lng: p.lng });
        for (const p of list) wholeBounds.extend({ lat: p.lat, lng: p.lng });
        // Fitting ends with 'idle', which updates the overview.
        if (list.length) map.fitBounds(wholeBounds, 48);
        else updateOverview();
      }
    },

    highlight(placeId, { focus = false } = {}) {
      if (activeId && activeId !== placeId) setPlaceIcon(activeId, false);
      activeId = placeId;
      miniStale = true;
      const entry = placeId && placeMarkers.get(placeId);
      drawLegs(entry ? entry.position : null);
      if (!entry) {
        info.close();
        return updateOverview();
      }
      setPlaceIcon(placeId, true);
      if (focus) {
        const zoom = Math.max(map.getZoom() ?? 0, PLACE_ZOOM);
        let center = entry.position;
        const projection = map.getProjection?.();
        if (projection) {
          const { down, left } = overviewClearance(overview, { width: container.clientWidth, height: container.clientHeight });
          const p = projection.fromLatLngToPoint(center);
          center = projection.fromPointToLatLng(new Point(p.x + left / 2 ** zoom, p.y - down / 2 ** zoom));
        }
        map.moveCamera({ center, zoom });
      }
      popup(entry, entry.name);
      updateOverview();
    },

    showAll,

    resize() {
      // Google Maps tracks its container size on its own.
    },

    destroy() {
      observer.disconnect();
      listeners.abort();
      for (const l of mapListeners) l.remove();
      info.close();
      clear(searchOverlays);
      clear([...placeMarkers.values()].map((e) => e.marker));
      container.replaceChildren();
      if (mini) {
        clear(miniItems);
        overviewMap.replaceChildren();
        overview.hidden = true;
      }
    },
  };
}
