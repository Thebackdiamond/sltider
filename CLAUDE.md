# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

"SL Sök": a search, departures, trip planner and nearby-stops app for Stockholm public transit (SL). A React frontend talks to a FastAPI backend that proxies the keyless Trafiklab APIs (SL Transport v1 and SL Journey Planner v2). UI text is Swedish in the source and translated to English by `t()` in `frontend/src/lib/i18n.js` (Swedish text is the key; add new strings to its `EN` table; the SV/EN button in the top bar switches and reloads). There is no database; user state lives in `localStorage` (`sl-*` keys). `memory/PRD.md` holds the product requirements and backlog, but check it against the code.

## Commands

Backend (from `backend/`):

```bash
pip install -r requirements.txt
uvicorn server:app --reload --port 8000
```

Frontend (from `frontend/`, Yarn 1 per `packageManager`):

```bash
yarn install
yarn start                                  # dev server on :3000
yarn build
yarn test --watchAll=false                  # Jest via craco
yarn test --watchAll=false path/to/x.test.js   # single file
```

Frontend tests are in `frontend/src/lib/` (`departures.test.js`, `useDismiss.test.js`); the backend has `backend/test_server.py` (pytest, not in requirements.txt). There is no lint script, and ESLint is disabled in `craco.config.js`.

Env vars: `frontend/.env.development` sets `REACT_APP_BACKEND_URL` for `yarn start` (the frontend appends `/api`); without it the app uses `/_/backend` on its own domain, which is how Vercel serves it. `backend/.env` sets `CORS_ORIGINS` (comma-separated). `backend/.env.local` (excluded locally via `.git/info/exclude`, not committed) sets `TRAFIKLAB_RT_KEY`; on Vercel set it as an environment variable. The backend never downloads SL's static GTFS from Trafiklab (keyed, about 2 downloads a day): `.github/workflows/static-gtfs.yml` does, twice a day, with the `TRAFIKLAB_STATIC_KEY` repo secret, and publishes `routes/trips/shapes.txt` as the release asset the backend reads (`STATIC_URL`; `STATIC_GTFS_URL` overrides it). It also publishes `stop-index.json.gz` (each stop's scheduled departures for the next 7 days, from `stop_times.txt`; `backend/tools/build_stop_index.py`), which nothing reads yet. Do not run that workflow or download from Trafiklab for testing; backend tests are blocked from the network by the `no_network` fixture.

## Architecture

### Backend (`backend/server.py`, single file)

All routes are under `/api`: `stops/search`, `departures/{site_id}`, `trips`, `nearby`, `vehicle`, `lines/search`, `lines/{id}`.

- `lines/search` matches a line number exactly against the cached SL `/v1/lines` list (1 h); `lines/{id}` adds the line's current disruptions (SL Deviations API, keyless) and, for rail, its track from `rail_lines.json`. `lines/{id}/vehicles` gives every live vehicle of a line: the realtime feeds name only the trip, so trips are tied to lines through SL's static GTFS (`trips.txt` -> `routes.txt`, from the GitHub release copy, downloaded at most every 12 h). Line numbers repeat across modes (Waxholm boats share them with metro and tram lines, replacement buses with rail), so the match is on (number, transport mode). The same download gives each trip's road shape (`shapes.txt`, thinned to ~15 m, about 3 s to parse and ~37 MB cached): buses on the line map follow their road, each shape sent once (`shapes` + each vehicle's `shape`; the client lists the ones it has in `have`). `trip_path` picks rail's OSM track when the stops fit it, else the trip's shape; `/vehicle` uses shapes only if that cache is already loaded.

- The full SL sites list is cached in memory for 10 minutes (`get_cached_sites`), pre-warmed at startup, and used by both search and nearby (haversine distance).
- Stop search merges three sources: the hand-curated `STATION_DATA` synonym/weight table (scores 2000+, so it outranks everything), `score_match` over the cached sites (with å/ä/ö normalization), and the SL v2 `stop-finder`, which adds locality and `global_id` but is only waited on briefly so a slow response does not block local results.
- `stops/search?places=true` (the planner's From/To only) also returns up to 5 addresses and points of interest after the stops (`type` `ADDRESS`/`POI`; `id` and `global_id` are the stop-finder's long id, which `/trips` takes as is). They have no departures.
- A stop has two identifiers: the short site `id` (used for departures) and `global_id` (preferred for trip planning). v2 results are merged into local ones by deriving the short id from `stopId` (strip the `18` prefix and leading zeros).
- `/vehicle` gives the live position of a departure's vehicle from the Trafiklab GTFS Regional Realtime feeds (the only keyed API; `TRAFIKLAB_RT_KEY`). The feeds have no line number, so a vehicle is found by matching the stop (via `/v1/stop-points` gids) and the expected time against TripUpdates, then looking the trip up in VehiclePositions. Two trips within 15 s of each other are treated as no match, and positions older than 3 minutes are dropped. Feeds are cached for 30 s (the Bronze key allows about 30 000 calls a month) and need gzip. Without the key the endpoint returns `configured: false` and the UI says live positions are off.
- `/vehicle` also returns `route` (the trip's stops, each with `passed`; the feed only keeps the last few passed stops, so the start of a bus line is not available without GTFS static data), `stop` (the exact stop point the departure leaves from; the board's own site can be a metro hall away), `poll` (seconds to wait: slower while the vehicle is far off) and, for rail, `path` (the whole line's track) and `ahead_path` (from the vehicle to the last stop). Tracks live in `backend/rail_lines.json` (one path per line number, METRO/TRAIN/TRAM only; buses reuse the numbers), built from OpenStreetMap by `python backend/tools/build_rail_lines.py` (rerun when lines change; the app never calls Overpass). The same tool writes `rail_stops.json`, each line's stations in track order (SL stop-point platforms of the line's kind near its track; `--stops` redoes only those), which `lines/{id}` returns as `stops` for the line map. `lines/search` leaves out replacement buses (group `Ersättningsbuss`) when the real line has the number. A track is used only if every stop ahead lies within 200 m of it and in order; otherwise the map draws straight lines between stops.
- `/trips` returns 502 when the journey planner responds with a non-200 status. Transport modes are inferred from Swedish product names. Times are returned as `HH:MM` in `Europe/Stockholm`.

### Frontend (`frontend/src/`)

- Nearly the whole app is in `App.js`: small components, the `useStopSearch` / `useFavorites` / `useRecentSearches` / `useNotifications` hooks, and one `Home` component holding all state for the three tabs (departures, planner, nearby map/list). The Leaflet maps live in `Maps.js` and load on demand (`React.lazy`), keeping Leaflet out of the first load; the CSS for them stays in `App.js` because the craco config loads CSS chunks without a runtime. There is no router: the app is one page, but the address mirrors what is shown (`?stop=` on departures, `?from=&to=` in the planner; `lib/url.js`) so reloads and shared links restore it. The departure board stops polling while the tab is hidden.
- `public/sw.js` (registered in `index.js`, production only) caches the app's own files network-first so the installed app opens offline; it never caches the API (`/_/…`). `public/manifest.json` makes it installable.
- Saved journeys can carry a daily weekday reminder (`clock`, rules in `dueClocks` in `lib/departures.js`, `useCommuterClock` in `App.js`); like alerts, it only fires while the app is open.
- The departure board is loaded by a single effect in `Home` (stop change, manual refresh, 15-second poll). `useNotifications` polls watched stops separately.
- Alert rules live in `lib/departures.js`. They compare `display_time` strings (`"Nu"`, `"1 min"` ... `"3 min"`), so changing the backend or SL display format affects alerts. Cancellation is detected from `state` or an "Inställd" deviation.
- Map tiles are keyless OpenStreetMap tiles, darkened with `.map-tiles` in `App.css`, which also themes popups, tooltips and routes. Do not switch to CARTO basemaps: they now answer 200 with an "API KEY REQUIRED" placeholder tile.
- Use the color tokens, not palette classes or hex: `text-foreground`, `text-muted-foreground`, `bg-primary` / `text-primary-foreground` (the inverted white button), `text-danger`, `text-highlight`, and `text-transit-*` / `*-fill` for transport modes. They are CSS variables in `index.css`, wired in `tailwind.config.js`. Map overlays use classes in `App.css` (`.location-dot`, `.route-leg`) because SVG attributes cannot read CSS variables. Use `.icon-btn` for icon-only buttons.
- `@/` aliases `src/` (`craco.config.js`, `jsconfig.json`). `components/ui/` holds only the shadcn/ui components in use (button, input, sonner, tabs); add others with the shadcn CLI (`components.json`) when needed,. Styling is Tailwind with a dark theme; custom classes such as `line-badge-*` are in `App.css` / `index.css`.

## Deployment

Vercel, configured in the root `vercel.json` as two `services` routed by `rewrites`: the frontend at `/` and the backend at `/_/backend`, in `arn1` (Stockholm). Vercel passes the full path on, so the backend strips `/_/backend` itself (`FastAPI(root_path=...)`). `index.js` includes Vercel Analytics and Speed Insights.

## Repository quirks

- The root ignore file is named `gitignore.txt`, so git does not apply it. `backend/.env` is tracked; check what you stage.
