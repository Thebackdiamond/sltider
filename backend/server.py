from fastapi import FastAPI, APIRouter, HTTPException, Query
from contextlib import asynccontextmanager
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
import os
import logging
import time
import unicodedata
import re
import asyncio
import gzip
import json
import math
from pathlib import Path
from pydantic import BaseModel, Field, ConfigDict
from typing import List, Optional
from datetime import datetime, timezone
import httpx
from zoneinfo import ZoneInfo
from google.transit import gtfs_realtime_pb2

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')
load_dotenv(ROOT_DIR / '.env.local')  # secrets such as TRAFIKLAB_RT_KEY, never committed

# Create a router with the /api prefix
api_router = APIRouter(prefix="/api")

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Start background cache warming without blocking startup"""
    async def warm_cache_background():
        """Warm cache in background without blocking startup"""
        try:
            await get_cached_sites()
            logger.info("Sites cache pre-warmed successfully")
        except Exception as exc:
            logger.warning(f"Failed to pre-warm sites cache: {exc}")
    
    # Start cache warming in background
    cache_task = asyncio.create_task(warm_cache_background())
    
    yield

    await _client.aclose()

    # Clean up background task on shutdown
    if not cache_task.done():
        cache_task.cancel()
        try:
            await cache_task
        except asyncio.CancelledError:
            pass

# Create the main app without a prefix
app = FastAPI(lifespan=lifespan)

# Trafiklab API base URLs (no key required)
SL_TRANSPORT_BASE = "https://transport.integration.sl.se/v1"
SL_JOURNEYPLANNER_V2_BASE = "https://journeyplanner.integration.sl.se/v2"

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)  # its INFO lines print request URLs, which carry the API key


# ── Pydantic Models ──────────────────────────────────────────────

class StopSearchResult(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str
    global_id: Optional[str] = None
    locality: Optional[str] = None
    type: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    score: Optional[int] = None


class Departure(BaseModel):
    model_config = ConfigDict(extra="ignore")
    line: str
    destination: str
    display_time: str
    scheduled: Optional[str] = None
    expected: Optional[str] = None
    transport_mode: str
    state: Optional[str] = None
    deviations: Optional[List[str]] = None
    stop_point_id: Optional[int] = None  # for /vehicle
    line_group: Optional[str] = None  # SL's own grouping, e.g. "Blåbuss", "Tvärbanan"


class DeparturesResponse(BaseModel):
    site_id: str
    site_name: str
    departures: List[Departure]


class LegStop(BaseModel):
    name: str
    lat: float
    lon: float
    platform_id: Optional[str] = None  # for /vehicle
    time: Optional[str] = None  # ISO, when the vehicle is at this stop


class TripLeg(BaseModel):
    model_config = ConfigDict(extra="ignore")
    origin: str
    destination: str
    line: Optional[str] = None
    transport_mode: str
    departure_time: str
    arrival_time: str
    duration_minutes: int
    origin_lat: Optional[float] = None
    origin_lon: Optional[float] = None
    dest_lat: Optional[float] = None
    dest_lon: Optional[float] = None
    path: Optional[List[List[float]]] = None  # the route's real shape, [[lat, lon], ...]
    stops: Optional[List[LegStop]] = None  # every stop along the leg


class Trip(BaseModel):
    model_config = ConfigDict(extra="ignore")
    legs: List[TripLeg]
    total_duration: int
    departure_time: str
    arrival_time: str
    interchanges: int = 0


class TripPlanResponse(BaseModel):
    trips: List[Trip]


# ── HTTP Client ──────────────────────────────────────────────────

# One shared client: reuses connections to SL instead of a new TLS handshake per request.
_client = httpx.AsyncClient(
    timeout=10.0,
    limits=httpx.Limits(max_keepalive_connections=20, max_connections=100),
)


@asynccontextmanager
async def get_http_client():
    yield _client


# ── Sites Cache for fast local search ────────────────────────────

_sites_cache = {"data": None, "timestamp": None}
CACHE_TTL = 600  # 10 minutes


_sites_lock = asyncio.Lock()


async def cached(cache, lock, ttl, load):
    """Return cache["data"] while fresh. Otherwise refresh once under the lock (others reuse the result);
    if the refresh fails, serve the stale data, or raise 502 when there is none."""
    def fresh():
        ts = cache["timestamp"]
        return cache["data"] is not None and ts is not None and time.time() - ts < ttl

    if fresh():
        return cache["data"]
    async with lock:
        if fresh():
            return cache["data"]
        try:
            data = await load()
        except Exception as exc:
            if cache["data"] is not None:
                logger.warning(f"Refresh failed, using stale cache: {exc}")
                return cache["data"]
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(status_code=502, detail="Failed to fetch data")
        cache.update(data=data, timestamp=time.time())
        return data


async def _load_sites():
    async with get_http_client() as http:
        response = await http.get(f"{SL_TRANSPORT_BASE}/sites", params={"expand": "true"})
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch stops")
    data = response.json()
    return data if isinstance(data, list) else data.get("sites", [])


async def get_cached_sites():
    """Get full sites list with caching for instant local search"""
    return await cached(_sites_cache, _sites_lock, CACHE_TTL, _load_sites)


# ── Smart search helpers ─────────────────────────────────────────

# Curated station dataset with synonyms and popularity weights
STATION_DATA = [
    {"name": "T-Centralen", "mode": "Tunnelbana", "weight": 100, "keywords": ["centralen", "t-cen", "tcen", "tcentralen", "sergels torg", "åhléns city", "vasagatan"]},
    {"name": "Stockholm City", "mode": "Pendeltåg", "weight": 95, "keywords": ["centralstation", "centralen", "t-centralen", "stockholm c", "stockholmc"]},
    {"name": "Slussen", "mode": "Tunnelbana", "weight": 85, "keywords": ["södermalmstorg", "katarinahissen", "gamla stan", "söder"]},
    {"name": "Gullmarsplan", "mode": "Tunnelbana, Tvärbana", "weight": 80, "keywords": ["söderort", "johanneshov", "mårtensdal", "bytesterminal"]},
    {"name": "Odenplan", "mode": "Tunnelbana, Pendeltåg", "weight": 75, "keywords": ["vasastan", "oden", "odenplan plaza"]},
    {"name": "Fridhemsplan", "mode": "Tunnelbana", "weight": 70, "keywords": ["kungsholmen", "västermalmsgallerian", "s:t eriksplan"]},
    {"name": "Hötorget", "mode": "Tunnelbana", "weight": 68, "keywords": ["kungsgatan", "sveavägen", "konserthuset", "filmstaden"]},
    {"name": "Liljeholmen", "mode": "Tunnelbana, Tvärbana", "weight": 65, "keywords": ["liljeholmstorget", "trekanten"]},
    {"name": "Östermalmstorg", "mode": "Tunnelbana", "weight": 65, "keywords": ["stureplan", "biblioteksgatan", "saluhallen", "östermalm"]},
    {"name": "Medborgarplatsen", "mode": "Tunnelbana", "weight": 62, "keywords": ["medis", "söderhallarna", "götgatan", "björns trädgård"]},
    {"name": "Skanstull", "mode": "Tunnelbana", "weight": 60, "keywords": ["ringvägen", "ringen", "eriksdal", "söder"]},
    {"name": "Solna", "mode": "Pendeltåg, Tvärbana", "weight": 60, "keywords": ["mall of scandinavia", "mos", "strawberry arena", "friends"]},
    {"name": "Alvik", "mode": "Tunnelbana, Tvärbana, Nockebybanan", "weight": 58, "keywords": ["traneberg", "bromma", "tvärbanan"]},
    {"name": "Sundbyberg", "mode": "Tunnelbana, Pendeltåg, Tvärbana", "weight": 55, "keywords": ["sumpan", "marabouparken", "sturegatan"]},
    {"name": "Tekniska högskolan", "mode": "Tunnelbana, Roslagsbanan", "weight": 55, "keywords": ["kth", "östra station", "roslagsbanan", "valhallavägen"]},
    {"name": "Flemingsberg", "mode": "Pendeltåg", "weight": 50, "keywords": ["södertörns högskola", "karolinska huddinge", "huddinge sjukhus"]},
    {"name": "Älvsjö", "mode": "Pendeltåg", "weight": 50, "keywords": ["stockholmsmässan", "mässan"]},
    {"name": "Danderyds sjukhus", "mode": "Tunnelbana", "weight": 48, "keywords": ["ds", "sjukhuset", "danderyd", "bussterminal"]},
    {"name": "Globen", "mode": "Tunnelbana", "weight": 45, "keywords": ["tele2 arena", "avicii arena", "slakthusområdet"]},
    {"name": "Södertälje centrum", "mode": "Pendeltåg", "weight": 45, "keywords": ["södertälje", "kringlan", "tom tits"]},
    {"name": "Ropsten", "mode": "Tunnelbana, Lidingöbanan", "weight": 45, "keywords": ["värtahamnen", "lidingö", "hjorthagen", "värtan"]},
    {"name": "Täby centrum", "mode": "Roslagsbanan", "weight": 40, "keywords": ["täby c", "täby", "tibble"]},
    {"name": "Universitetet", "mode": "Tunnelbana, Roslagsbanan", "weight": 40, "keywords": ["stockholms universitet", "su", "frescati"]},
    {"name": "Kista", "mode": "Tunnelbana", "weight": 40, "keywords": ["kista galleria", "kistamässan", "silicon valley"]},
    {"name": "Skärholmen", "mode": "Tunnelbana", "weight": 38, "keywords": ["skhlm", "skärholmen c", "kungens kurva"]},
    {"name": "Vällingby", "mode": "Tunnelbana", "weight": 35, "keywords": ["vällingby c", "vällingby centrum"]},
    {"name": "Jakobsberg", "mode": "Pendeltåg", "weight": 35, "keywords": ["jakan", "barkarby"]},
    {"name": "Märsta", "mode": "Pendeltåg", "weight": 35, "keywords": ["arlanda", "sigtuna buss"]},
    {"name": "Farsta strand", "mode": "Tunnelbana, Pendeltåg", "weight": 30, "keywords": ["farsta"]},
    {"name": "Nynäshamn", "mode": "Pendeltåg", "weight": 20, "keywords": ["nynäs", "gotlandsfärjan", "färjeterminal"]},
]

def normalize_swedish(text: str) -> str:
    """Normalize Swedish characters for flexible matching."""
    replacements = {
        'å': 'a', 'ä': 'a', 'ö': 'o',
        'é': 'e', 'è': 'e', 'ü': 'u',
    }
    text = text.lower()
    for src, dst in replacements.items():
        text = text.replace(src, dst)
    return text

# Build lookup indices for fast synonym matching
_synonym_index: dict[str, list[dict]] = {}  # normalized keyword -> list of station entries

def _build_synonym_index():
    """Build a flat index: normalized keyword/name → station entries"""
    for station in STATION_DATA:
        # Index the station name itself (normalized, stripped of hyphens/spaces)
        for variant in _name_variants(station["name"]):
            _synonym_index.setdefault(variant, []).append(station)
        # Index each keyword
        for kw in station["keywords"]:
            for variant in _name_variants(kw):
                _synonym_index.setdefault(variant, []).append(station)

def _name_variants(name: str) -> list[str]:
    """Generate normalized variants of a name for matching.
    'T-Centralen' -> ['t-centralen', 'tcentralen', 't centralen']"""
    low = name.lower().strip()
    normed = normalize_swedish(low)
    no_hyphen = low.replace("-", "").replace(" ", "")
    normed_no_hyphen = normed.replace("-", "").replace(" ", "")
    return list({low, normed, no_hyphen, normed_no_hyphen})

_build_synonym_index()


def _strip_all(text: str) -> str:
    """Remove hyphens, spaces, and special chars for loose matching."""
    return re.sub(r'[\s\-/:,()]+', '', text.lower())


def match_synonyms(query: str) -> list[tuple[str, int]]:
    """Match query against synonym index. Returns list of (station_name, boosted_score)."""
    q = query.lower().strip()
    q_stripped = _strip_all(q)
    q_normed = normalize_swedish(q)
    q_normed_stripped = _strip_all(q_normed)

    hits: dict[str, int] = {}

    for key, stations in _synonym_index.items():
        matched = False
        # Exact keyword match
        if key == q or key == q_stripped or key == q_normed or key == q_normed_stripped:
            matched = True
        # Keyword starts with query
        elif key.startswith(q) or key.startswith(q_stripped) or key.startswith(q_normed) or key.startswith(q_normed_stripped):
            matched = True
        # Query starts with keyword (e.g. "tcentralen" starts with "tcen")
        elif q_stripped.startswith(key) or q_normed_stripped.startswith(key):
            matched = True

        if matched:
            for station in stations:
                name = station["name"]
                weight = station["weight"]
                # Score: base 2000 (always above normal matches) + weight for ordering
                score = 2000 + weight
                if name not in hits or hits[name] < score:
                    hits[name] = score

    return list(hits.items())


def size_boost(site: dict) -> int:
    """Hubs (many stop areas, e.g. Odenplan 3, Stockholm City 11) rank above same-quality small stops."""
    return min(len(site.get("stop_areas") or []), 10) * 6


def score_match(query: str, name: str) -> int:
    """Score a stop name against a query. Higher = better match."""
    q = query.lower().strip()
    n = name.lower().strip()
    q_stripped = _strip_all(q)
    n_stripped = _strip_all(n)

    # Exact match
    if q == n or q_stripped == n_stripped:
        return 1000

    # Name starts with query (with and without hyphens/spaces)
    if n.startswith(q) or n_stripped.startswith(q_stripped):
        return 900

    # Word boundary match
    words = re.split(r'[\s/,()-]+', n)
    for word in words:
        if word.startswith(q):
            return 800

    # Contains
    if q in n or q_stripped in n_stripped:
        return 600

    # Swedish normalization
    nq = normalize_swedish(q)
    nn = normalize_swedish(n)
    nq_stripped = _strip_all(nq)
    nn_stripped = _strip_all(nn)

    if nn.startswith(nq) or nn_stripped.startswith(nq_stripped):
        return 700

    nwords = re.split(r'[\s/,()-]+', nn)
    for word in nwords:
        if word.startswith(nq):
            return 650

    if nq in nn or nq_stripped in nn_stripped:
        return 500

    return 0


# ── Routes ───────────────────────────────────────────────────────

@api_router.get("/")
async def root():
    return {"message": "Stockholm Transit Search API"}


LOCAL_WAIT = 1.5  # seconds


@api_router.get("/stops/search")
async def search_stops(q: str = Query(..., min_length=2, max_length=60)):
    """Smart stop search — synonym matching + local cache + v2 stop-finder."""
    results_map: dict[str, StopSearchResult] = {}

    # 0) Check synonym/keyword matches first (instant, in-memory)
    synonym_hits = match_synonyms(q)
    synonym_names = {name.lower() for name, _ in synonym_hits}
    synonym_scores = {name.lower(): score for name, score in synonym_hits}

    async def local_search():
        """Fast local search from cached sites, boosted by synonym data"""
        try:
            sites = await get_cached_sites()
            for site in sites:
                site_name = site.get("name", "")
                site_name_lower = site_name.lower()

                # Check if this site matches a synonym hit
                syn_score = 0
                for syn_name in synonym_names:
                    if syn_name == site_name_lower:  # exact only: 'sundbyberg' must not boost 'Sundbybergs skola'
                        syn_score = synonym_scores.get(syn_name, 0)
                        break

                sc = score_match(q, site_name)

                # Use the higher of synonym score or direct match score
                final_score = max(sc, syn_score)

                if final_score > 0:
                    if final_score < 2000:  # curated synonym scores already carry their own weights
                        final_score += size_boost(site)
                    sid = str(site.get("id", ""))
                    results_map[sid] = StopSearchResult(
                        id=sid,
                        name=site_name,
                        global_id=str(site.get("gid", "")) if site.get("gid") else None,
                        locality=site.get("note") or None,
                        type=site.get("type", "STOP"),
                        lat=site.get("lat"),
                        lon=site.get("lon"),
                        score=final_score,
                    )
        except Exception as exc:
            logger.warning(f"Local search failed: {exc}")

    async def v2_search():
        """SL v2 stop-finder for fuzzy matching + global IDs + locality"""
        try:
            async with get_http_client() as http:
                response = await http.get(
                    f"{SL_JOURNEYPLANNER_V2_BASE}/stop-finder",
                    params={"name_sf": q, "type_sf": "any", "any_obj_filter_sf": 2},
                    timeout=3.0,
                )
                if response.status_code == 200:
                    data = response.json()
                    for loc in data.get("locations", []):
                        global_id = loc.get("id", "")
                        name = loc.get("disassembledName") or loc.get("name", "")
                        props = loc.get("properties", {})
                        short_id = props.get("stopId", "")
                        if short_id.startswith("18"):
                            short_id = short_id[2:]
                        short_id = short_id.lstrip("0") or short_id
                        coords = loc.get("coord", [None, None])
                        match_q = loc.get("matchQuality", 0)
                        locality = props.get("mainLocality") or loc.get("parent", {}).get("name")

                        if short_id and short_id not in results_map:
                            results_map[short_id] = StopSearchResult(
                                id=short_id, name=name, global_id=global_id,
                                locality=locality, type="STOP",
                                lat=coords[0] if len(coords) > 0 else None,
                                lon=coords[1] if len(coords) > 1 else None,
                                score=match_q,
                            )
                        elif short_id and short_id in results_map:
                            existing = results_map[short_id]
                            existing.global_id = global_id
                            if not existing.locality:
                                existing.locality = locality
                            if match_q > 0 and existing.score is not None:
                                existing.score = max(existing.score, match_q)
        except Exception as exc:
            logger.warning(f"V2 stop-finder failed/timed out: {exc}")

    # Run both searches in parallel, but don't wait for v2 if it's slow
    local_task = asyncio.create_task(local_search())
    v2_task = asyncio.create_task(v2_search())

    # Local search is instant when the stop list is cached. On a cold start the list takes seconds to load:
    # do not wait for it (the task keeps running and warms the cache for the next search)
    try:
        await asyncio.wait_for(asyncio.shield(local_task), timeout=LOCAL_WAIT)
    except asyncio.TimeoutError:
        logger.info("Stop list still loading, answering from the stop-finder")

    if len(results_map) == 0:
        # No local results - wait for v2 (up to 3s)
        try:
            await asyncio.wait_for(asyncio.shield(v2_task), timeout=3.0)
        except asyncio.TimeoutError:
            logger.info("V2 stop-finder timed out")
    else:
        # Have local results - wait up to 1.5s for v2 to add locality info
        try:
            await asyncio.wait_for(asyncio.shield(v2_task), timeout=1.5)
        except asyncio.TimeoutError:
            pass  # Return local results without v2 enrichment

    results = sorted(results_map.values(), key=lambda r: r.score or 0, reverse=True)
    return results[:15]


DEP_TTL = 10  # seconds: every board and alert watching the same stop shares one SL call
_dep_cache: dict = {}  # (site_id, forecast) -> (timestamp, response)
_dep_inflight: dict = {}  # (site_id, forecast) -> running fetch


@api_router.get("/departures/{site_id}", response_model=DeparturesResponse)
async def get_departures(
    site_id: str, forecast: int = Query(60, ge=1, le=240, description="Forecast in minutes")
):
    """Get real-time departures for a specific stop/station"""
    key = (site_id, forecast)
    hit = _dep_cache.get(key)
    if hit and time.time() - hit[0] < DEP_TTL:
        return hit[1]
    task = _dep_inflight.get(key)
    if task is None:  # callers that arrive while a fetch runs wait for it instead of starting their own
        task = _dep_inflight[key] = asyncio.ensure_future(_fetch_departures(site_id, forecast))
        task.add_done_callback(lambda _: _dep_inflight.pop(key, None))
    response = await asyncio.shield(task)
    now = time.time()
    for k in [k for k, (ts, _) in _dep_cache.items() if now - ts > 60]:  # keep the cache small
        del _dep_cache[k]
    _dep_cache[key] = (now, response)
    return response


async def _fetch_departures(site_id: str, forecast: int):
    try:
        async with get_http_client() as http:
            response = await http.get(
                f"{SL_TRANSPORT_BASE}/sites/{site_id}/departures",
                params={"forecast": forecast},
            )

            if response.status_code == 404:
                raise HTTPException(status_code=404, detail="Stop not found")

            if response.status_code != 200:
                logger.error(f"SL API error: {response.status_code}")
                if 400 <= response.status_code < 500:
                    raise HTTPException(status_code=404, detail="Stop not found or invalid ID")
                raise HTTPException(status_code=502, detail="Failed to fetch departures")

            data = response.json()
            departures = []
            raw_departures = data.get("departures", [])

            site_name = f"Stop {site_id}"
            if raw_departures and raw_departures[0].get("stop_area"):
                site_name = raw_departures[0]["stop_area"].get("name", site_name)
            # a site can hold several named stops (Karlaplan metro + Värtavägen buses): the site's own name, not the first departure's.
            # Only the list already in memory: the 1.6 MB download must not hold up the board.
            site_name = next((s["name"] for s in _sites_cache["data"] or [] if str(s.get("id")) == site_id and s.get("name")), site_name)

            for dep in raw_departures:
                line_info = dep.get("line", {})
                transport_mode = line_info.get("transport_mode", "BUS")
                scheduled = dep.get("scheduled")
                expected = dep.get("expected")
                display = dep.get("display", "")

                departures.append(
                    Departure(
                        line=line_info.get("designation", "?"),
                        destination=dep.get("destination", "Unknown"),
                        display_time=display or calculate_display_time(expected or scheduled),
                        scheduled=scheduled,
                        expected=expected,
                        transport_mode=transport_mode,
                        state=dep.get("state"),
                        stop_point_id=(dep.get("stop_point") or {}).get("id"),
                        line_group=line_info.get("group_of_lines"),
                        deviations=[d.get("message", "") for d in dep.get("deviations", [])]
                        if dep.get("deviations")
                        else None,
                    )
                )

            departures.sort(key=lambda x: x.expected or x.scheduled or "9999")

            return DeparturesResponse(
                site_id=site_id,
                site_name=site_name,
                departures=departures[:30],
            )

    except httpx.RequestError as exc:
        logger.error(f"HTTP request error: {exc}")
        raise HTTPException(status_code=502, detail="Failed to connect to SL API")


def to_stockholm(iso_str: str) -> datetime:
    """Parse an ISO time as Stockholm time (naive input is assumed to be Stockholm)."""
    dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
    tz = ZoneInfo("Europe/Stockholm")
    return dt.replace(tzinfo=tz) if dt.tzinfo is None else dt.astimezone(tz)


def calculate_display_time(time_str: Optional[str]) -> str:
    """Calculate display time from ISO timestamp"""
    if not time_str:
        return "?"
    try:
        dt = to_stockholm(time_str)
        diff = (dt - datetime.now(dt.tzinfo)).total_seconds() / 60

        if diff < 1:
            return "Nu"
        elif diff < 60:
            return f"{int(diff)} min"
        else:
            return dt.strftime("%H:%M")
    except Exception:
        return time_str


def point_coords(point):
    """SL journey points carry their position as coord: [lat, lon]."""
    coord = point.get("coord") or []
    return (coord[0], coord[1]) if len(coord) == 2 else (None, None)


@api_router.get("/trips", response_model=TripPlanResponse)
async def plan_trip(
    origin_id: str = Query(..., description="Origin stop global ID"),
    dest_id: str = Query(..., description="Destination stop global ID"),
    date: Optional[str] = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$", description="Date in YYYY-MM-DD format (default: today)"),
    time: Optional[str] = Query(None, pattern=r"^\d{2}:\d{2}$", description="Time in HH:MM format (default: now)"),
    time_type: Optional[str] = Query("departure", description="Time type: 'departure' or 'arrival'"),
    transport_modes: Optional[str] = Query(None, description="Comma-separated transport modes: BUS,METRO,TRAIN,TRAM,SHIP"),
):
    """Plan a trip using SL Journey Planner v2 with advanced options"""
    try:
        async with get_http_client() as http:
            params = {
                "name_origin": origin_id,
                "name_destination": dest_id,
                "type_origin": "any",
                "type_destination": "any",
                "calc_number_of_trips": 3,
                "format": "json",
            }

            # Add date/time if provided
            if date:
                params["date"] = date
            if time:
                params["time"] = time
            if time_type in ["departure", "arrival"]:
                params["time_type"] = time_type

            # Add transport mode filter if provided
            if transport_modes:
                # Map to SL's format
                mode_map = {
                    "BUS": "bus",
                    "METRO": "metro",
                    "TRAIN": "train",
                    "TRAM": "tram",
                    "SHIP": "ship",
                }
                modes = [mode_map.get(m.upper(), m.lower()) for m in transport_modes.split(",")]
                params["transport_modes"] = ",".join(modes)

            response = await http.get(
                f"{SL_JOURNEYPLANNER_V2_BASE}/trips", params=params
            )
            
            logger.info(f"SL API response status: {response.status_code}")
            logger.info(f"SL API params: {params}")

            if response.status_code != 200:
                logger.error(f"Journey planner error: {response.status_code}")
                logger.error(f"Response: {response.text}")
                raise HTTPException(status_code=502, detail="Journey planner error")

            data = response.json()
            journeys = data.get("journeys", [])
            logger.info(f"SL API journeys count: {len(journeys)}")
            
            trips = []

            for journey in journeys:
                legs = []
                for leg in journey.get("legs", []):
                    origin_data = leg.get("origin", {})
                    dest_data = leg.get("destination", {})
                    transport = leg.get("transportation", {})
                    product = transport.get("product", {})

                    # Get stop names (parent has the nice name)
                    origin_parent = origin_data.get("parent", {})
                    dest_parent = dest_data.get("parent", {})
                    origin_name = origin_parent.get("disassembledName") or origin_parent.get("name", origin_data.get("name", "?"))
                    dest_name = dest_parent.get("disassembledName") or dest_parent.get("name", dest_data.get("name", "?"))

                    # Get times
                    dep_time = origin_data.get("departureTimeEstimated") or origin_data.get("departureTimePlanned", "")
                    arr_time = dest_data.get("arrivalTimeEstimated") or dest_data.get("arrivalTimePlanned", "")

                    # Format times as HH:MM for trip planning
                    dep_display = format_time(dep_time)
                    
                    # Transport mode
                    product_name = product.get("name", "")
                    line_name = transport.get("disassembledName") or transport.get("number", "")

                    # Map SL product names to transport modes
                    if "tunnelbana" in product_name.lower():
                        mode = "METRO"
                    elif "buss" in product_name.lower() or "bus" in product_name.lower():
                        mode = "BUS"
                    elif "pendeltåg" in product_name.lower() or "tåg" in product_name.lower():
                        mode = "TRAIN"
                    elif "spårvagn" in product_name.lower() or "tram" in product_name.lower():
                        mode = "TRAM"
                    elif "båt" in product_name.lower() or "färja" in product_name.lower():
                        mode = "SHIP"
                    else:
                        mode = "OTHER"

                    path = [c for c in leg.get("coords") or [] if len(c) == 2]
                    stops = [
                        LegStop(
                            name=(st.get("parent") or {}).get("disassembledName") or st.get("name", "?"),
                            lat=st["coord"][0],
                            lon=st["coord"][1],
                            platform_id=st.get("id"),
                            time=st.get("departureTimeEstimated") or st.get("departureTimePlanned")
                            or st.get("arrivalTimeEstimated") or st.get("arrivalTimePlanned"),
                        )
                        for st in leg.get("stopSequence") or []
                        if len(st.get("coord") or []) == 2
                    ]
                    origin_lat, origin_lon = point_coords(origin_data)
                    dest_lat, dest_lon = point_coords(dest_data)
                    legs.append(
                        TripLeg(
                            origin=origin_name,
                            destination=dest_name,
                            departure_time=dep_display,
                            arrival_time=format_time(arr_time),
                            duration_minutes=leg.get("duration", 0) // 60,
                            transport_mode=mode,
                            line=line_name,
                            origin_lat=origin_lat,
                            origin_lon=origin_lon,
                            dest_lat=dest_lat,
                            dest_lon=dest_lon,
                            path=path or None,
                            stops=stops or None,
                        )
                    )

                if legs:
                    total_duration = journey.get("tripRtDuration") or journey.get("tripDuration", 0)
                    trips.append(
                        Trip(
                            legs=legs,
                            total_duration=total_duration // 60,
                            departure_time=legs[0].departure_time,
                            arrival_time=legs[-1].arrival_time,
                            interchanges=journey.get("interchanges", 0),
                        )
                    )

            return TripPlanResponse(trips=trips)

    except httpx.RequestError as exc:
        logger.error(f"HTTP request error: {exc}")
        raise HTTPException(status_code=502, detail="Failed to connect to SL API")


def format_time(iso_str: str) -> str:
    """Format ISO time to HH:MM with Stockholm timezone"""
    if not iso_str:
        return "?"
    try:
        return to_stockholm(iso_str).strftime("%H:%M")
    except Exception:
        return iso_str


@api_router.get("/lines")
async def get_lines(
    transport_mode: Optional[str] = Query(None, description="Filter: BUS, METRO, TRAIN, TRAM")
):
    """Get all lines, optionally filtered by transport mode"""
    try:
        async with get_http_client() as http:
            response = await http.get(
                f"{SL_TRANSPORT_BASE}/lines",
                params={"transport_authority_id": 1},
            )
            if response.status_code != 200:
                raise HTTPException(status_code=502, detail="Failed to fetch lines")

            data = response.json()
            lines = data if isinstance(data, list) else data.get("lines", [])

            if transport_mode:
                lines = [
                    line
                    for line in lines
                    if line.get("transport_mode", "").upper() == transport_mode.upper()
                ]

            return {"lines": lines[:100]}

    except httpx.RequestError as exc:
        logger.error(f"HTTP request error: {exc}")
        raise HTTPException(status_code=502, detail="Failed to connect to SL API")


@api_router.get("/nearby")
async def nearby_stops(
    lat: float = Query(..., description="Latitude"),
    lon: float = Query(..., description="Longitude"),
    radius: int = Query(1000, ge=50, le=5000, description="Radius in meters"),
):
    """Find nearby stops using cached sites list and distance calculation"""
    import math

    def haversine(lat1, lon1, lat2, lon2):
        R = 6371000  # Earth radius in meters
        phi1, phi2 = math.radians(lat1), math.radians(lat2)
        dphi = math.radians(lat2 - lat1)
        dlam = math.radians(lon2 - lon1)
        a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2) ** 2
        return 2 * R * math.atan2(math.sqrt(a), math.sqrt(1 - a))

    try:
        sites = await get_cached_sites()
        try:
            areas = (await cached(_gids_cache, _gids_lock, 86400, _load_gids))["area"]
        except Exception:  # the rail flag is a bonus: still answer without it
            areas = {}
        nearby = []

        for site in sites:
            s_lat = site.get("lat")
            s_lon = site.get("lon")
            if s_lat is None or s_lon is None:
                continue

            dist = haversine(lat, lon, s_lat, s_lon)
            if dist <= radius:
                nearby.append(
                    {
                        "id": str(site.get("id", "")),
                        "name": site.get("name", ""),
                        "locality": site.get("note") or None,
                        "lat": s_lat,
                        "lon": s_lon,
                        "distance": round(dist),
                        "rail": any(areas.get(a) in ("METROSTN", "RAILWSTN") for a in site.get("stop_areas") or []),
                    }
                )

        nearby.sort(key=lambda x: x["distance"])
        return {"stops": nearby[:20]}

    except Exception as exc:
        logger.error(f"Nearby search error: {exc}")
        raise HTTPException(status_code=502, detail="Failed to find nearby stops")


# ── Live vehicles (Trafiklab GTFS Regional Realtime) ─────────────

RT_BASE = "https://opendata.samtrafiken.se/gtfs-rt/sl"
RT_TTL = 15  # seconds; one fetch is shared by every request
_realtime_cache = {"data": None, "timestamp": None}
_realtime_lock = asyncio.Lock()
_gids_cache = {"data": None, "timestamp": None}
_gids_lock = asyncio.Lock()


async def _load_gids():
    """SL stop point id and journey-planner platform id -> the GTFS stop id the feeds use."""
    async with get_http_client() as http:
        response = await http.get(f"{SL_TRANSPORT_BASE}/stop-points")
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch stop points")
    points = response.json()
    return {
        "point": {p["id"]: str(p["gid"]) for p in points if p.get("gid")},
        "platform": {str(p["pattern_point_gid"]): str(p["gid"]) for p in points if p.get("gid") and p.get("pattern_point_gid")},
        "area": {p["stop_area"]["id"]: p["stop_area"].get("type") for p in points if p.get("stop_area")},  # stop area id -> METROSTN, RAILWSTN, BUSTERM...
        "place": {
            str(p["gid"]): {"name": (p.get("stop_area") or {}).get("name") or p.get("name", "?"), "lat": p["lat"], "lon": p["lon"]}
            for p in points if p.get("gid") and p.get("lat") and p.get("lon")
        },
    }


def _parse_feed(content: bytes):
    if content[:2] == b"\x1f\x8b":  # some responses arrive gzipped even after httpx decoding
        content = gzip.decompress(content)
    feed = gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(content)
    return feed


async def _load_realtime():
    async with get_http_client() as http:
        responses = await asyncio.gather(
            *(http.get(f"{RT_BASE}/{name}.pb", params={"key": os.environ["TRAFIKLAB_RT_KEY"]})
              for name in ("TripUpdates", "VehiclePositions"))
        )
    if any(r.status_code != 200 for r in responses):
        raise HTTPException(status_code=502, detail="Realtime feed error")
    updates, vehicles = (_parse_feed(r.content) for r in responses)
    stops = {}  # GTFS stop id -> [(unix time, trip id)]
    routes = {}  # trip id -> [(GTFS stop id, unix time)] in order; the feed keeps stops the trip has already passed
    for e in updates.entity:
        routes[e.trip_update.trip.trip_id] = [
            (u.stop_id, u.departure.time or u.arrival.time) for u in e.trip_update.stop_time_update
        ]
        for u in e.trip_update.stop_time_update:
            for ts in {u.arrival.time, u.departure.time} - {0}:
                stops.setdefault(u.stop_id, []).append((ts, e.trip_update.trip.trip_id))
    positions = {
        e.vehicle.trip.trip_id: {
            "lat": e.vehicle.position.latitude,
            "lon": e.vehicle.position.longitude,
            "bearing": e.vehicle.position.bearing,
            "timestamp": e.vehicle.timestamp,
        }
        for e in vehicles.entity
        if e.vehicle.HasField("position")
    }
    return {"stops": stops, "positions": positions, "routes": routes}


def match_trip(stops, stop_gid, when, window=60, margin=15):
    """The trip expected at this stop closest to `when` (unix seconds).
    The feeds carry no line number, so two trips less than `margin` seconds apart are too close to call: None."""
    best = {}
    for ts, trip in stops.get(stop_gid, []):
        d = abs(ts - when)
        if d <= window and d < best.get(trip, window + 1):
            best[trip] = d
    ranked = sorted(best.items(), key=lambda kv: kv[1])
    if not ranked or (len(ranked) > 1 and ranked[1][1] - ranked[0][1] < margin):
        return None
    return ranked[0][0]


def poll_interval(whens, now):
    """Seconds until a client should ask again: the further off the soonest upcoming time, the slower."""
    ahead = min((w - now for w in whens if w > now), default=0)
    for limit, seconds in ((120, 15), (600, 30), (1800, 60)):
        if ahead <= limit:
            return seconds
    return 120


# Track of every SL rail line, built from OpenStreetMap by tools/build_rail_lines.py: {"10": [[lat, lon], ...]}
try:
    RAIL_LINES = json.loads((ROOT_DIR / "rail_lines.json").read_text())
except (OSError, ValueError):
    RAIL_LINES = {}  # without it the map falls back to straight lines between stops
RAIL_MODES = {"METRO", "TRAIN", "TRAM"}  # buses reuse the numbers (40, 43...), and have too many stops to need this
OFF_TRACK = 200  # metres: a stop further than this from the line is not on it (real stops sit 10-90 m off, a few 160)


def _locate(path, point):
    """Nearest spot on the path: (distance in metres, position along it as segment index + 0..1)."""
    ky = 111_320
    kx = ky * math.cos(math.radians(point[0]))
    best = (float("inf"), 0.0)
    for i in range(len(path) - 1):
        ax, ay = (path[i][1] - point[1]) * kx, (path[i][0] - point[0]) * ky
        bx, by = (path[i + 1][1] - point[1]) * kx, (path[i + 1][0] - point[0]) * ky
        dx, dy = bx - ax, by - ay
        t = 0.0 if dx == dy == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / (dx * dx + dy * dy)))
        d = math.hypot(ax + t * dx, ay + t * dy)
        if d < best[0]:
            best = (d, i + t)
    return best


def _at(path, pos):
    i = min(int(pos), len(path) - 2)
    t = pos - i
    return [path[i][0] + t * (path[i + 1][0] - path[i][0]), path[i][1] + t * (path[i + 1][1] - path[i][1])]


def rail_path(line, mode, stops, vehicle=None):
    """The line's track from the vehicle (or the first stop ahead) to the last stop, or None.
    `stops` are the stops still ahead, in order, as [lat, lon]."""
    path = RAIL_LINES.get(line)
    if mode not in RAIL_MODES or not path or len(stops) < 2:
        return None
    spots = [_locate(path, p) for p in stops]
    if any(d > OFF_TRACK for d, _ in spots):
        return None  # the timetable runs somewhere this line's track does not (OSM can lag behind SL)
    order = [pos for _, pos in spots]
    if not (all(b >= a - 0.5 for a, b in zip(order, order[1:])) or all(b <= a + 0.5 for a, b in zip(order, order[1:]))):
        return None  # the stops jump back and forth along the track: a loop or a wrong match
    first, last = spots[0], spots[-1]
    start = first
    if vehicle:
        v = _locate(path, vehicle)
        if v[0] <= OFF_TRACK:
            start = v
    a, b = start[1], last[1]
    if a == b:
        return None
    lo, hi = sorted((a, b))
    piece = [_at(path, lo)] + path[int(lo) + 1 : int(hi) + 1 if hi > int(hi) else int(hi)] + [_at(path, hi)]
    return piece if a < b else piece[::-1]


def trip_route(realtime, places, trip, now):
    """The whole line of a trip, as [{name, lat, lon, passed}]. Stops we have no coordinates for are skipped.
    `passed`: the trip left that stop more than a minute ago."""
    rows = [{**places[s], "passed": bool(ts and ts <= now - 60)} for s, ts in realtime["routes"].get(trip, []) if s in places]
    last = max((i for i, r in enumerate(rows) if r["passed"]), default=-1)
    for i in range(last):  # a stop without a time between two passed stops is behind us too
        rows[i]["passed"] = True
    return rows


@api_router.get("/vehicle")
async def vehicle_position(
    at: List[str] = Query(..., max_length=12, description="Time at each stop, ISO 8601 (same order as the ids)"),
    stop_point_id: List[int] = Query([], description="SL stop point ids (departure board)"),
    platform_id: List[str] = Query([], description="Journey planner platform ids (trips)"),
    line: Optional[str] = Query(None, max_length=4, description="Line number on the board: adds the track of rail lines"),
    mode: Optional[str] = Query(None, max_length=5, description="METRO, TRAIN or TRAM (with line)"),
):
    """Live position of the vehicle expected at these stops at these times (first stop that matches wins), or {"vehicle": null}."""
    ids = stop_point_id or platform_id
    if bool(stop_point_id) == bool(platform_id) or len(ids) != len(at):
        raise HTTPException(status_code=422, detail="Give one id per time, stop_point_id or platform_id")
    if not os.environ.get("TRAFIKLAB_RT_KEY"):
        return {"vehicle": None, "configured": False}
    try:
        whens = [to_stockholm(t).timestamp() for t in at]
    except ValueError:
        raise HTTPException(status_code=422, detail="Bad time")
    all_gids = await cached(_gids_cache, _gids_lock, 86400, _load_gids)
    gids = all_gids["point" if stop_point_id else "platform"]
    realtime = await cached(_realtime_cache, _realtime_lock, RT_TTL, _load_realtime)
    poll = poll_interval(whens, time.time())

    def answer(vehicle, route):
        coords = lambda ps: [[p["lat"], p["lon"]] for p in ps]
        here = [vehicle["lat"], vehicle["lon"]] if vehicle else None
        # rail: the part of the track still ahead of the vehicle, and (checked by that) the whole line's track
        ahead = rail_path(line, mode, coords(p for p in route or [] if not p["passed"]), here) if line else None
        # shortcut: the line's raw track, so it also runs past the end of a short-turning trip; clip it to the trip if that shows up
        path = RAIL_LINES[line] if ahead else None
        # the stop point itself (the board's stop is centred on the whole station, which can be a metro hall away from the bus stop)
        stop = all_gids["place"].get(gids.get(ids[0]))
        return {"vehicle": vehicle, "route": route, "path": path, "ahead_path": ahead, "stop": stop, "poll": poll, "configured": True}

    route = None  # the first matched trip's line, even when its vehicle is not reporting
    for ident, when in zip(ids, whens):
        trip = match_trip(realtime["stops"], gids.get(ident), when)
        if trip and route is None:
            route = trip_route(realtime, all_gids["place"], trip, time.time())
        vehicle = realtime["positions"].get(trip) if trip else None
        # a vehicle that stopped reporting is not "live"
        if vehicle and time.time() - vehicle["timestamp"] <= 180:
            return answer(vehicle, route)
    return answer(None, route)


# ── App setup ────────────────────────────────────────────────────

app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.environ.get("CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)


