# Providers

A provider supplies everything that depends on a map/data service. The app ships two:

- `google.js` – Google Maps Platform (default when an API key is configured)
- `osm.js` – free OpenStreetMap-based services (fallback, and the mode used with no key)

`main.js` loads one lazily, and if Google throws `ProviderUnavailableError` (quota used
up, key rejected, SDK failed to load) it remembers that (see `core/availability.js`),
switches to the OSM provider and retries the same operation.

## Contract

```js
const provider = createXxxProvider(options);

provider.id               // 'google' | 'osm'
provider.supportsTransit  // boolean – can travelTimes() take mode 'transit'?
provider.attributionHtml  // footer attribution (trusted static HTML)
provider.suggestFooter    // short plain-text attribution under autocomplete suggestions

await provider.ready()    // load SDKs; throws ProviderUnavailableError if unusable

// Autocomplete while typing. Biased to Israel, Hebrew results, each place once.
// `value` (default: title) is what the field gets when it's picked, e.g. a street with its town.
await provider.suggest(query, { signal })
//   -> [{ title, subtitle?, value?, resolve: () => Promise<{label, lat, lng} | null> }]

// Free text -> best match, or null when nothing matches.
await provider.geocode(text)            // -> {label, lat, lng} | null

// Driving route between two points, for drawing and for sampling the midpoint.
await provider.route(a, b, { departure })
//   -> { path: [{lat, lng}, ...], timeline?: [sec at each vertex], distanceMeters, durationSec } | null

// Driving routes, best first: forced through `via` points in order, or with
// alternatives (used to go around the West Bank when the Green Line filter is on).
await provider.routes(a, b, { departure, via: [{lat, lng}], alternatives: true })   // -> Route[]

// Travel-time matrix in seconds; null where there is no route.
await provider.travelTimes(origins, destinations, mode, { departure })
//   origins/destinations: [{lat, lng}], mode: 'car' | 'transit'
//   -> number|null [origins.length][destinations.length]
//   Chunk internally to respect the service's per-request limits.
//   Optional: the matrix's `snapped` property, for each destination where the
//   service met the road ({lat, lng, distance: meters away}) or null. OSM sets it
//   (OSRM snaps however far the road is); the group search moves a point at sea to it.

// Meeting places around a point, for the category ids in core/categories.js.
await provider.searchPlaces(center, radiusMeters, categoryIds, { keep })   // keep (optional): the user's filter, to apply before any cut per category
//   -> Place[], best-first within each category (popularity/quality); with `partial: true` on the array
//      when some of the requests for them failed, so whole kinds may be missing

// Map view (Google content must be shown on a Google map, per Google's terms).
// `overview`: the corner box for the small zoomed-out map (see MapView).
await provider.createMap(containerElement, { overview })   // -> MapView

// Optional: a map is about to be made (createMap follows). Google holds its billed
// calls from now until the map has shown whether the key works.
provider.expectMap?.()
```

`departure` is a `Date` or `null` (leave now).

### Place

```js
{
  id: string,             // stable and unique across categories
  name: string,
  lat: number, lng: number,
  category: string,       // one of core/categories.js ids
  typeLabel?: string,     // Hebrew type label, e.g. 'בית קפה'
  rating?: number,        // 1..5
  ratingCount?: number,
  openNow?: boolean|null, // null/undefined = unknown
  hours?: string,         // OSM opening_hours, when understood: openNow is worked out from it when shown (cached and shared places too)
  address?: string,
  photoUrl?: string,
  mapsUrl?: string,       // link to the place on Google Maps, if known
  source: 'google'|'osm',
}
```

### MapView

```js
view.kind                                  // 'google' | 'leaflet'
view.showSearch({ a, b, route, midpoint, radius })  // route: [{lat,lng}] | null
                                           // group: also points, and cutOff when there's no middle
view.showPlaces(places, { numbering, onSelect })    // numbering: Map(placeId -> n)
view.highlight(placeId, { focus })   // focus: zoom in on the place
view.showAll()                       // zoom out to the whole search
view.resize()
view.destroy()
```

While the view is zoomed in past the whole search (the two points and the places),
it shows the `overview` box: a small map of the whole search with a frame around
what the big map shows. Tapping the box calls `showAll()`.

### Errors

- `ProviderUnavailableError(message, { reason })` — switch providers. `reason` is
  `'quota' | 'auth' | 'not-configured' | 'load-failed'`.
- `ProviderRequestError` — a failed request that switching wouldn't fix. Set
  `err.userMessage` (Hebrew) when there's something useful to tell the user.
- Abort errors from `signal` must propagate unchanged.
