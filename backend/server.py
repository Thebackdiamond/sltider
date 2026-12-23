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
import csv
import io
import zipfile
import json
import math
from array import array
from collections import Counter
from functools import lru_cache
from pathlib import Path
from pydantic import BaseModel, ConfigDict
from typing import List, Optional
from datetime import datetime, timedelta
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
app = FastAPI(lifespan=lifespan, root_path="/_/backend")  # Vercel passes the public path on: /_/backend is stripped when present

# Trafiklab API base URLs (no key required)
SL_TRANSPORT_BASE = "https://transport.integration.sl.se/v1"
SL_JOURNEYPLANNER_V2_BASE = "https://journeyplanner.integration.sl.se/v2"
SL_DEVIATIONS_BASE = "https://deviations.integration.sl.se/v1"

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
    modes: list[str] = []  # transport modes that stop here, from its stop areas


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
    line_id: Optional[int] = None  # for /lines/{id}/vehicles
    direction_code: Optional[int] = None  # to find the next one after a cancelled departure
    replacement: bool = False  # leaves from the stop's replacement-traffic stop, not the stop itself
    ahead: Optional[int] = None  # rail: stations from here to the destination, to tell which of two is further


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
    line_group: Optional[str] = None  # "Blåbuss" for blue buses (BLUE_BUSES)
    departure_time: str
    arrival_time: str
    duration_minutes: int
    origin_lat: Optional[float] = None
    origin_lon: Optional[float] = None
    dest_lat: Optional[float] = None
    dest_lon: Optional[float] = None
    path: Optional[List[List[float]]] = None  # the route's real shape, [[lat, lon], ...]
    stops: Optional[List[LegStop]] = None  # every stop along the leg
    line_path: Optional[List[List[float]]] = None  # rail only: the whole line's track, to show the part beyond the leg
    line_stops: Optional[List[List]] = None  # rail only: the line's stations, [lat, lon, name]
    direction: Optional[str] = None  # where the line is headed
    platform: Optional[str] = None  # platform/stand the leg departs from
    distance_m: Optional[int] = None  # walking distance
    deviations: Optional[List[str]] = None  # SL's notices for this leg: delays, line notices, lifts out at its stops
    cancelled: bool = False
    planned_departure: Optional[str] = None  # HH:MM, only when the live time is a minute or more off it
    planned_arrival: Optional[str] = None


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


# ── Sites Cache for fast local search ────────────────────────────

_sites_cache = {"data": None, "timestamp": None}
CACHE_TTL = 600  # 10 minutes


_sites_lock = asyncio.Lock()


RETRY_AFTER = 30  # seconds before a failed refresh is tried again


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
                cache["timestamp"] = time.time() - ttl + RETRY_AFTER  # the next callers get the old copy at once, not their own 10 s wait
                return cache["data"]
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(status_code=502, detail="Failed to fetch data")
        cache.update(data=data, timestamp=time.time())
        return data


async def _load_sites():
    response = await _client.get(f"{SL_TRANSPORT_BASE}/sites", params={"expand": "true"})
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch stops")
    data = response.json()
    return data if isinstance(data, list) else data.get("sites", [])


async def get_cached_sites():
    """Get full sites list with caching for instant local search"""
    return await cached(_sites_cache, _sites_lock, CACHE_TTL, _load_sites)


# SL's blue bus lines (group_of_lines "Blåbuss" in /v1/lines?transport_authority_id=1, December 2026).
# Fixed list; backend/tools/check_blue_buses.py (monthly GitHub Action) says when SL changes it.
BLUE_BUSES = {"1", "2", "3", "4", "5", "6", "172", "173", "175", "176", "177", "178", "179", "471", "474", "670", "676", "677", "873", "875"}


AREA_MODE = {"METROSTN": "METRO", "RAILWSTN": "TRAIN", "TRAMSTN": "TRAM", "BUSTERM": "BUS", "SHIPBER": "SHIP", "FERRYBER": "SHIP"}
MODE_ORDER = ["METRO", "TRAIN", "TRAM", "BUS", "SHIP"]


def site_modes(site, areas):
    found = {AREA_MODE.get(areas.get(a)) for a in site.get("stop_areas") or []}
    return [m for m in MODE_ORDER if m in found]


def haversine(lat1, lon1, lat2, lon2):
    R = 6371000  # Earth radius in meters
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2) ** 2
    return 2 * R * math.atan2(math.sqrt(a), math.sqrt(1 - a))


_repl_memo: tuple = (None, {})


def replacements(sites):
    """Replacement-traffic stops (note "ersättning…") -> the regular stop of the same name within 2 km, as {replacement id: original id}."""
    global _repl_memo
    if _repl_memo[0] is not sites:
        by_name = {}
        for x in sites:
            if not (x.get("note") or "").startswith("ersättning"):
                by_name.setdefault(x.get("name"), []).append(x)
        found = {}
        for x in sites:
            if (x.get("note") or "").startswith("ersättning") and x.get("lat") is not None:
                near = [(haversine(x["lat"], x["lon"], o["lat"], o["lon"]), o) for o in by_name.get(x["name"], []) if o.get("lat") is not None]
                if near and min(near, key=lambda t: t[0])[0] <= 2000:
                    found[str(x["id"])] = str(min(near, key=lambda t: t[0])[1]["id"])
        _repl_memo = (sites, found)
    return _repl_memo[1]


# ── Smart search helpers ─────────────────────────────────────────

# Curated station dataset with synonyms and popularity weights
STATION_DATA = [
    {"name": "T-Centralen", "weight": 100, "keywords": ["centralen", "t-cen", "tcen", "tcentralen", "sergels torg", "åhléns city", "vasagatan"]},
    {"name": "Stockholm City", "locality": "Stockholm", "weight": 95, "keywords": ["centralstation", "centralen", "t-centralen", "stockholm c", "stockholmc"]},
    {"name": "Slussen", "weight": 85, "keywords": ["södermalmstorg", "katarinahissen", "gamla stan", "söder"]},
    {"name": "Gullmarsplan", "weight": 80, "keywords": ["söderort", "johanneshov", "mårtensdal", "bytesterminal"]},
    {"name": "Odenplan", "weight": 75, "keywords": ["vasastan", "oden", "odenplan plaza"]},
    {"name": "Fridhemsplan", "weight": 70, "keywords": ["kungsholmen", "västermalmsgallerian", "s:t eriksplan"]},
    {"name": "Hötorget", "weight": 68, "keywords": ["kungsgatan", "sveavägen", "konserthuset", "filmstaden"]},
    {"name": "Liljeholmen", "weight": 65, "keywords": ["liljeholmstorget", "trekanten"]},
    {"name": "Östermalmstorg", "weight": 65, "keywords": ["stureplan", "biblioteksgatan", "saluhallen", "östermalm"]},
    {"name": "Medborgarplatsen", "weight": 62, "keywords": ["medis", "söderhallarna", "götgatan", "björns trädgård"]},
    {"name": "Skanstull", "weight": 60, "keywords": ["ringvägen", "ringen", "eriksdal", "söder"]},
    {"name": "Solna", "weight": 60, "keywords": ["mall of scandinavia", "mos", "strawberry arena", "friends"]},
    {"name": "Alvik", "weight": 58, "keywords": ["traneberg", "bromma", "tvärbanan"]},
    {"name": "Sundbyberg", "weight": 55, "keywords": ["sumpan", "marabouparken", "sturegatan"]},
    {"name": "Tekniska högskolan", "weight": 55, "keywords": ["kth", "östra station", "roslagsbanan", "valhallavägen"]},
    {"name": "Flemingsberg", "weight": 50, "keywords": ["södertörns högskola", "karolinska huddinge", "huddinge sjukhus"]},
    {"name": "Älvsjö", "weight": 50, "keywords": ["stockholmsmässan", "mässan"]},
    {"name": "Danderyds sjukhus", "weight": 48, "keywords": ["ds", "sjukhuset", "danderyd", "bussterminal"]},
    {"name": "Globen", "weight": 45, "keywords": ["tele2 arena", "avicii arena", "slakthusområdet"]},
    {"name": "Södertälje centrum", "weight": 45, "keywords": ["södertälje", "kringlan", "tom tits"]},
    {"name": "Ropsten", "weight": 45, "keywords": ["värtahamnen", "lidingö", "hjorthagen", "värtan"]},
    {"name": "Täby centrum", "weight": 40, "keywords": ["täby c", "täby", "tibble"]},
    {"name": "Universitetet", "weight": 40, "keywords": ["stockholms universitet", "su", "frescati"]},
    {"name": "Kista", "weight": 40, "keywords": ["kista galleria", "kistamässan", "silicon valley"]},
    {"name": "Skärholmen", "weight": 38, "keywords": ["skhlm", "skärholmen c", "kungens kurva"]},
    {"name": "Vällingby", "weight": 35, "keywords": ["vällingby c", "vällingby centrum"]},
    {"name": "Jakobsberg", "weight": 35, "keywords": ["jakan", "barkarby"]},
    {"name": "Märsta", "weight": 35, "keywords": ["arlanda", "sigtuna buss"]},
    {"name": "Farsta strand", "weight": 30, "keywords": ["farsta"]},
    {"name": "Nynäshamn", "weight": 20, "keywords": ["nynäs", "gotlandsfärjan", "färjeterminal"]},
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

# Curated localities, for stops whose SL site has no note
STATION_LOCALITY = {s["name"].lower(): s["locality"] for s in STATION_DATA if "locality" in s}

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


@lru_cache(maxsize=20000)
def _prep(name: str):
    """Every form of a stop name that score_match compares, built once per name (the stop list is ~7k names, searched on every keystroke)."""
    n = name.lower().strip()
    nn = normalize_swedish(n)
    return n, _strip_all(n), re.split(r'[\s/,()-]+', n), nn, _strip_all(nn), re.split(r'[\s/,()-]+', nn)


def score_match(query: str, name: str) -> int:
    """Score a stop name against a query. Higher = better match."""
    q = query.lower().strip()
    q_stripped = _strip_all(q)
    n, n_stripped, words, nn, nn_stripped, nwords = _prep(name)

    # Exact match
    if q == n or q_stripped == n_stripped:
        return 1000

    # Name starts with query (with and without hyphens/spaces)
    if n.startswith(q) or n_stripped.startswith(q_stripped):
        return 900

    # Word boundary match
    if any(word.startswith(q) for word in words):
        return 800

    # Contains
    if q in n or q_stripped in n_stripped:
        return 600

    # Swedish normalization
    nq = normalize_swedish(q)
    nq_stripped = _strip_all(nq)

    if nn.startswith(nq) or nn_stripped.startswith(nq_stripped):
        return 700

    if any(word.startswith(nq) for word in nwords):
        return 650

    if nq in nn or nq_stripped in nn_stripped:
        return 500

    return 0


# ── Routes ───────────────────────────────────────────────────────

@api_router.get("/")
async def root():
    return {"message": "Stockholm Transit Search API"}


LOCAL_WAIT = 1.5  # seconds
SEARCH_TTL = 30  # seconds: the same query is not sent to SL's stop-finder again
_search_cache: dict = {}  # (lowercased query, places) -> (timestamp, results)
PLACE_TYPES = {"street": "ADDRESS", "singlehouse": "ADDRESS", "crossing": "ADDRESS", "poi": "POI"}


@api_router.get("/stops/search")
async def search_stops(q: str = Query(..., min_length=2, max_length=60), places: bool = False):
    """Smart stop search — synonym matching + local cache + v2 stop-finder.
    `places`: addresses and points of interest too (for the trip planner), after the stops."""
    ckey = (q.strip().lower(), places)
    hit = _search_cache.get(ckey)
    if hit and time.time() - hit[0] < SEARCH_TTL:
        return hit[1]
    results_map: dict[str, StopSearchResult] = {}
    found_places: list[StopSearchResult] = []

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
                        locality=site.get("note") or STATION_LOCALITY.get(site_name_lower),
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
            response = await _client.get(
                f"{SL_JOURNEYPLANNER_V2_BASE}/stop-finder",
                # filter bits: 2 stops, 4 streets, 8 addresses, 32 points of interest
                params={"name_sf": q, "type_sf": "any", "any_obj_filter_sf": 46 if places else 2},
                timeout=3.0,
            )
            if response.status_code == 200:
                data = response.json()
                for loc in data.get("locations", []):
                    global_id = loc.get("id", "")
                    name = loc.get("disassembledName") or loc.get("name", "")
                    if kind := PLACE_TYPES.get(loc.get("type")):
                        coords = loc.get("coord") or [None, None]
                        found_places.append(StopSearchResult(
                            id=global_id, global_id=global_id, name=name, type=kind,
                            locality=(loc.get("parent") or {}).get("name"),
                            lat=coords[0], lon=coords[1], score=loc.get("matchQuality", 0),
                        ))
                        continue
                    props = loc.get("properties", {})
                    short_id = props.get("stopId", "")
                    if short_id.startswith("18"):
                        short_id = short_id[2:]
                    short_id = short_id.lstrip("0") or short_id
                    # an SL global id ends in the site id; stopId can name another stop area (Tcentralen 9004, not 9001).
                    # Other operators' ids (9021…) do not follow this.
                    if len(global_id) == 16 and global_id.startswith("9091001") and global_id.isdigit():
                        short_id = str(int(global_id[-6:]))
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

    if len(results_map) == 0 or places:
        # No local results, or places wanted (only v2 has them) - wait for v2 (up to 3s)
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

    results = sorted(results_map.values(), key=lambda r: r.score or 0, reverse=True)[:15]
    if local_task.done():  # the modes are a bonus: no stop list or stop-point list, no icons
        try:
            areas = (await cached(_gids_cache, _gids_lock, 86400, _load_gids))["area"]
            sites = await get_cached_sites()
            by_id = {str(x.get("id")): x for x in sites}
            repl = replacements(sites)
            for r in results:
                if r.id in by_id:
                    extra = [a for rid, oid in repl.items() if oid == r.id for a in by_id[rid].get("stop_areas") or []]
                    r.modes = site_modes({"stop_areas": (by_id[r.id].get("stop_areas") or []) + extra}, areas)
            results = [r for r in results if r.id not in repl]  # replacement stops are reached through their original
        except Exception as exc:
            logger.warning(f"Stop modes unavailable: {exc}")
    if places:
        results += sorted(found_places, key=lambda r: r.score or 0, reverse=True)[:5]
    if local_task.done() and v2_task.done():  # an answer without the stop list or the stop-finder is not worth keeping
        if len(_search_cache) > 500:
            _search_cache.clear()
        _search_cache[ckey] = (time.time(), results)
    return results


DEP_TTL = 10  # seconds: every board and alert watching the same stop shares one SL call
_dep_cache: dict = {}  # (site_id, forecast) -> (timestamp, response)
_dep_inflight: dict = {}  # (site_id, forecast) -> running fetch


@api_router.get("/departures/{site_id}", response_model=DeparturesResponse)
async def get_departures(
    site_id: int, forecast: int = Query(60, ge=1, le=240, description="Forecast in minutes")
):
    """Get real-time departures for a specific stop/station"""
    site_id = int(replacements(_sites_cache["data"] or []).get(str(site_id), site_id))  # a replacement stop is never shown on its own
    key = (site_id, forecast)
    hit = _dep_cache.get(key)
    if hit and time.time() - hit[0] < DEP_TTL:
        return hit[1]
    task = _dep_inflight.get(key)
    if task is None:  # callers that arrive while a fetch runs wait for it instead of starting their own
        task = _dep_inflight[key] = asyncio.ensure_future(_fetch_departures(str(site_id), forecast))
        task.add_done_callback(lambda _: _dep_inflight.pop(key, None))
    response = await asyncio.shield(task)
    now = time.time()
    for k in [k for k, (ts, _) in _dep_cache.items() if now - ts > 60]:  # keep the cache small
        del _dep_cache[k]
    _dep_cache[key] = (now, response)
    return response


def stops_ahead(line, mode, here, destination):
    names = [s[2] for s in RAIL_STOPS.get(line, [])] if mode in RAIL_MODES else []
    return abs(names.index(destination) - names.index(here)) if here in names and destination in names else None


def is_cancelled(dep):  # same rule as isCancelled in frontend/src/lib/departures.js
    return dep.state == "CANCELLED" or any(m.lower().startswith("inställd") for m in dep.deviations or [])


async def _fetch_departures(site_id: str, forecast: int):
    try:
        response = await _client.get(
            f"{SL_TRANSPORT_BASE}/sites/{site_id}/departures",
            params={"forecast": forecast},
        )
        extra = [rid for rid, oid in replacements(_sites_cache["data"] or []).items() if oid == site_id]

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
        for rid in extra:  # the original's replacement stops: their buses are part of this board; a failure there must not lose the board
            try:
                more = await _client.get(f"{SL_TRANSPORT_BASE}/sites/{rid}/departures", params={"forecast": forecast})
                if more.status_code == 200:
                    raw_departures += [{**d, "replacement": True} for d in more.json().get("departures", [])]
            except httpx.RequestError:
                pass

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
                    line_id=line_info.get("id"),
                    replacement=bool(dep.get("replacement")),
                    direction_code=dep.get("direction_code"),
                    ahead=stops_ahead(line_info.get("designation"), transport_mode, (dep.get("stop_area") or {}).get("name"), dep.get("destination")),
                    deviations=[d.get("message", "") for d in dep.get("deviations", [])]
                    if dep.get("deviations")
                    else None,
                )
            )

        departures.sort(key=lambda x: x.expected or x.scheduled or "9999")

        # 30 rows per mode (buses must not crowd the metro out of its filter), plus the later ones
        # the board needs to say what to take instead of a cancelled one
        per_mode = Counter()
        kept = set()
        for i, d in enumerate(departures):
            if per_mode[d.transport_mode] < 30:
                per_mode[d.transport_mode] += 1
                kept.add(i)
        way = lambda d: (d.line, d.transport_mode, d.direction_code)
        gone = {way(departures[i]) for i in kept if is_cancelled(departures[i])}

        return DeparturesResponse(
            site_id=site_id,
            site_name=site_name,
            departures=[d for i, d in enumerate(departures) if i in kept or way(d) in gone],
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


def leg_mode(product_name: str) -> str:
    """Map an SL product name ("Tunnelbana", "Pendeltåg", ...) to a transport mode."""
    name = product_name.lower()
    if "tunnelbana" in name:
        return "METRO"
    if "buss" in name or "bus" in name:
        return "BUS"
    if "tåg" in name:
        return "TRAIN"
    if "spårvagn" in name or "tram" in name:
        return "TRAM"
    if "båt" in name or "färja" in name:
        return "SHIP"
    return "OTHER"


def point_name(point: dict) -> str:
    """A stop's parent has the nice stop name; an address or place has only its own (its parent is just "Stockholm")."""
    parent = point.get("parent") or {}
    if parent.get("type") == "stop":
        return parent.get("disassembledName") or parent.get("name", "?")
    return point.get("disassembledName") or point.get("name", "?")


INFO_RANK = {"veryHigh": 0, "high": 1, "normal": 2, "low": 3, "veryLow": 4}


def leg_notices(leg: dict) -> List[str]:
    """The leg's notices, most important first. SL attaches lift and escalator notices (stopInfo) to the legs that start
    or end at that station, and repeats some under several ids."""
    infos = sorted(leg.get("infos") or [], key=lambda i: INFO_RANK.get(i.get("priority"), 2))
    titles = (link.get("title", "").strip() for i in infos for link in (i.get("infoLinks") or [])[:1])
    return list(dict.fromkeys(t for t in titles if t))


def planned_if_off(point: dict, kind: str) -> Optional[str]:
    """The timetable time as HH:MM when the live time is at least a minute away from it."""
    planned, live = point.get(f"{kind}TimePlanned"), point.get(f"{kind}TimeEstimated")
    try:
        off = planned and live and abs((to_stockholm(live) - to_stockholm(planned)).total_seconds()) >= 60
    except ValueError:
        return None
    return format_time(planned) if off else None


def parse_leg(leg: dict) -> TripLeg:
    origin_data = leg.get("origin", {})
    dest_data = leg.get("destination", {})
    transport = leg.get("transportation", {})

    origin_name = point_name(origin_data)
    dest_name = point_name(dest_data)

    dep_time = origin_data.get("departureTimeEstimated") or origin_data.get("departureTimePlanned", "")
    arr_time = dest_data.get("arrivalTimeEstimated") or dest_data.get("arrivalTimePlanned", "")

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
    mode = leg_mode((transport.get("product") or {}).get("name", ""))
    line = transport.get("disassembledName") or transport.get("number", "")
    # only when the leg's stops sit on the track (same check as the live map)
    track = RAIL_LINES.get(line) if mode in RAIL_MODES else None
    if mode == "BUS":
        track = bus_line_path(_trip_lines_cache["data"], line, [[s.lat, s.lon] for s in stops])
    on_track = bool(track) and (mode == "BUS" or track_ahead(track, [[s.lat, s.lon] for s in stops]) is not None)
    return TripLeg(
        origin=origin_name,
        destination=dest_name,
        departure_time=format_time(dep_time),
        arrival_time=format_time(arr_time),
        duration_minutes=leg.get("duration", 0) // 60,
        transport_mode=mode,
        line=line,
        line_path=track if on_track else None,
        line_stops=RAIL_STOPS.get(line) if on_track and mode != "BUS" else None,
        origin_lat=origin_lat,
        origin_lon=origin_lon,
        dest_lat=dest_lat,
        dest_lon=dest_lon,
        path=path or None,
        stops=stops or None,
        direction=(transport.get("destination") or {}).get("name"),
        # platformName is the signposted "Läge H" / "Spår 2"; properties.platform is an internal 1-5 counter, not shown anywhere on site
        platform=(origin_data.get("properties") or {}).get("platformName"),
        distance_m=leg.get("distance"),
        deviations=leg_notices(leg) or None,
        cancelled=any("CANCELLED" in s for s in (leg.get("realtimeStatus") or [])
                      + ((origin_data.get("properties") or {}).get("realtimeStatus") or [])),
        planned_departure=planned_if_off(origin_data, "departure"),
        planned_arrival=planned_if_off(dest_data, "arrival"),
    )


def parse_journey(journey: dict) -> Optional[Trip]:
    legs = [parse_leg(leg) for leg in journey.get("legs", [])]
    # a "walk" within one station (same name both ends) is only noise
    legs = [l for l in legs if l.line or l.origin != l.destination]
    if not legs:
        return None
    total_duration = journey.get("tripRtDuration") or journey.get("tripDuration", 0)
    return Trip(
        legs=legs,
        total_duration=total_duration // 60,
        departure_time=legs[0].departure_time,
        arrival_time=legs[-1].arrival_time,
        interchanges=journey.get("interchanges", 0),
    )


def global_stop_id(stop_id: str) -> str:
    """A short site id (9001) as the planner's global id (9091001000009001); the planner finds nothing for short ids."""
    return f"9091001{stop_id.zfill(9)}" if stop_id.isdigit() and len(stop_id) <= 9 else stop_id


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
    arrive = time_type == "arrival"
    params = {
        "name_origin": global_stop_id(origin_id),
        "name_destination": global_stop_id(dest_id),
        "type_origin": "any",
        "type_destination": "any",
        "calc_number_of_trips": 3,  # SL's maximum
        "format": "json",
        # SL ignores date/time/time_type; it reads only these itd_* names
        "itd_trip_date_time_dep_arr": "arr" if arrive else "dep",
    }
    if date or time:
        params["itd_date"] = (date or datetime.now(ZoneInfo("Europe/Stockholm")).strftime("%Y-%m-%d")).replace("-", "")
    if time:
        params["itd_time"] = time.replace(":", "")

    # SL has no working mode filter (it ignores transport_modes), so trips are filtered here
    modes = {m.strip().upper() for m in transport_modes.split(",")} if transport_modes else None

    try:
        journeys = await fetch_journeys(params)
    except httpx.RequestError as exc:
        logger.error(f"HTTP request error: {exc}")
        raise HTTPException(status_code=502, detail="Failed to connect to SL API")

    # SL returns at most 3 and its batches overlap, so ask from just past them (just before, when arriving by a time)
    # "leave now": SL starts its list a minute or two early, so trips that have already left are skipped
    after = None if (date or time) or arrive else datetime.now(ZoneInfo("Europe/Stockholm"))
    trips = unique_trips(journeys, modes, after)
    for _ in range(2):
        if len(journeys) < 3 or len(trips) >= 6:
            break
        try:
            if arrive:
                edge = min(to_stockholm(j["legs"][-1]["destination"]["arrivalTimePlanned"]) for j in journeys) - timedelta(minutes=1)
            else:
                edge = max(to_stockholm(j["legs"][0]["origin"]["departureTimePlanned"]) for j in journeys) + timedelta(minutes=1)
            more = await fetch_journeys({**params, "itd_date": edge.strftime("%Y%m%d"), "itd_time": edge.strftime("%H%M")})
        except (HTTPException, httpx.RequestError, KeyError, IndexError, ValueError) as exc:
            logger.warning(f"Further trip request skipped: {exc!r}")  # what we have still stands
            break
        journeys = more + journeys if arrive else journeys + more
        count, trips = len(trips), unique_trips(journeys, modes, after)
        if len(trips) == count:
            break
    trips = trips[-6:] if arrive else trips[:6]
    for leg in (leg for trip in trips for leg in trip.legs):
        if leg.transport_mode == "BUS" and leg.line in BLUE_BUSES:
            leg.line_group = "Blåbuss"

    return TripPlanResponse(trips=trips)


def leaves(journey: dict) -> Optional[datetime]:
    """When a journey starts (its live time when SL has one), or None when it does not say."""
    origin = ((journey.get("legs") or [{}])[0]).get("origin") or {}
    when = origin.get("departureTimeEstimated") or origin.get("departureTimePlanned")
    return to_stockholm(when) if when else None


def unique_trips(journeys: list, modes: Optional[set] = None, after: Optional[datetime] = None) -> List[Trip]:
    """Parsed trips without repeats; with `modes`, only trips whose every ride (not walk) is one of them;
    with `after`, only trips that leave then or later."""
    trips, seen = [], set()
    kept = (j for j in journeys if not after or (leaves(j) or after) >= after)
    for trip in filter(None, map(parse_journey, kept)):
        if modes and any(l.line and l.transport_mode not in modes for l in trip.legs):
            continue
        key = (trip.departure_time, trip.arrival_time, tuple(l.line for l in trip.legs))
        if key not in seen:
            seen.add(key)
            trips.append(trip)
    return trips


async def fetch_journeys(params: dict) -> list:
    response = await _client.get(f"{SL_JOURNEYPLANNER_V2_BASE}/trips", params=params)
    if response.status_code != 200:
        logger.error(f"Journey planner error {response.status_code}: {response.text}")
        raise HTTPException(status_code=502, detail="Journey planner error")
    return response.json().get("journeys", [])


def format_time(iso_str: str) -> str:
    """Format ISO time to HH:MM with Stockholm timezone"""
    if not iso_str:
        return "?"
    try:
        return to_stockholm(iso_str).strftime("%H:%M")
    except Exception:
        return iso_str


# ── Lines ─────────────────────────────────────────────────────────

_lines_cache = {"data": None, "timestamp": None}
_lines_lock = asyncio.Lock()


async def _load_lines():
    response = await _client.get(f"{SL_TRANSPORT_BASE}/lines", params={"transport_authority_id": 1})
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch lines")
    return [
        {
            "id": l["id"],
            "line": l.get("designation") or str(l["id"]),
            "transport_mode": l.get("transport_mode"),
            "name": l.get("name") or "",
            "group": l.get("group_of_lines") or "",
            "line_group": "Blåbuss" if l.get("transport_mode") == "BUS" and l.get("designation") in BLUE_BUSES else None,
        }
        for group in response.json().values() for l in group
    ]


async def get_cached_lines():
    return await cached(_lines_cache, _lines_lock, 3600, _load_lines)


@api_router.get("/lines/search")
async def search_lines(q: str = Query(..., min_length=1, max_length=10)):
    """Lines whose number is exactly q. A rail line's replacement buses share its number: they are left out (a deviation
    tells about them) unless nothing else has the number."""
    q = q.strip().upper()
    found = [l for l in await get_cached_lines() if l["line"].upper() == q]
    return [l for l in found if l["group"] != "Ersättningsbuss"] or found


@api_router.get("/lines/{line_id}")
async def line_info(line_id: int, lang: str = "sv"):
    """A line, its current disruptions and, for rail, its track and stations."""
    line = next((l for l in await get_cached_lines() if l["id"] == line_id), None)
    if not line:
        raise HTTPException(status_code=404, detail="Unknown line")
    deviations = await line_deviations(line_id, lang)
    rail = line["transport_mode"] in RAIL_MODES
    path = RAIL_LINES.get(line["line"]) if rail else None
    stops = [{"lat": a, "lon": o, "name": n} for a, o, n in RAIL_STOPS.get(line["line"], [])] if rail else None
    return {**line, "deviations": deviations, "path": path, "stops": stops}


DEV_TTL = 60  # seconds: disruption notices change over minutes, and every open line card asks every 15 s
_dev_cache: dict = {}  # (line id, language) -> (timestamp, deviations)


async def line_deviations(line_id: int, lang: str = "sv"):
    """The line's current disruptions as [{header, details}], or None when SL does not answer (not cached)."""
    lang = "en" if lang == "en" else "sv"  # only these two, so the cache stays small
    hit = _dev_cache.get((line_id, lang))
    if hit and time.time() - hit[0] < DEV_TTL:
        return hit[1]
    try:
        response = await _client.get(f"{SL_DEVIATIONS_BASE}/messages", params={"line": line_id, "transport_authority": 1})
        messages = response.json() if response.status_code == 200 else None
    except (httpx.HTTPError, ValueError):
        messages = None
    if messages is None:
        return None  # unavailable: the card still shows the line and its map
    deviations = []
    for m in messages:
        variants = m.get("message_variants") or []
        pick = lambda code: next((v for v in variants if v.get("language") == code), None)
        v = pick(lang) or pick("sv") or (variants[0] if variants else None)  # SL does not always translate
        if v:
            deviations.append({"header": v.get("header") or "", "details": (v.get("details") or "").strip()})
    _dev_cache[(line_id, lang)] = (time.time(), deviations)  # bounded: one entry per SL line
    return deviations


@api_router.get("/nearby")
async def nearby_stops(
    lat: float = Query(..., description="Latitude"),
    lon: float = Query(..., description="Longitude"),
    radius: int = Query(1000, ge=50, le=5000, description="Radius in meters"),
):
    """Find nearby stops using cached sites list and distance calculation"""
    try:
        sites = await get_cached_sites()
        try:
            areas = (await cached(_gids_cache, _gids_lock, 86400, _load_gids))["area"]
        except Exception:  # the rail flag is a bonus: still answer without it
            areas = {}
        nearby = []
        repl = replacements(sites)

        for site in sites:
            s_lat = site.get("lat")
            s_lon = site.get("lon")
            if s_lat is None or s_lon is None:
                continue

            dist = haversine(lat, lon, s_lat, s_lon)
            if dist <= radius and str(site.get("id")) not in repl:
                nearby.append(
                    {
                        "id": str(site.get("id", "")),
                        "name": site.get("name", ""),
                        "locality": site.get("note") or None,
                        "lat": s_lat,
                        "lon": s_lon,
                        "distance": round(dist),
                        "modes": site_modes(site, areas),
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
RT_TTL = 30  # seconds; one fetch (2 calls) is shared by every request. Bronze key: ~30 000 calls a month, so ~120 an hour while a map is open
_realtime_cache = {"data": None, "timestamp": None}
_realtime_lock = asyncio.Lock()
_gids_cache = {"data": None, "timestamp": None}
_gids_lock = asyncio.Lock()


async def _load_gids():
    """SL stop point id and journey-planner platform id -> the GTFS stop id the feeds use."""
    response = await _client.get(f"{SL_TRANSPORT_BASE}/stop-points")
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
    responses = await asyncio.gather(
        *(_client.get(f"{RT_BASE}/{name}.pb", params={"key": os.environ["TRAFIKLAB_RT_KEY"]})
          for name in ("TripUpdates", "VehiclePositions"))
    )
    if any(r.status_code != 200 for r in responses):
        raise HTTPException(status_code=502, detail="Realtime feed error")
    updates, vehicles = (_parse_feed(r.content) for r in responses)
    stops = {}  # GTFS stop id -> [(unix time, trip id)]
    routes = {}  # trip id -> [(GTFS stop id, unix time, arrival or else that time)] in order; the feed keeps stops the trip has already passed
    for e in updates.entity:
        routes[e.trip_update.trip.trip_id] = [
            (u.stop_id, u.departure.time or u.arrival.time, u.arrival.time or u.departure.time) for u in e.trip_update.stop_time_update
        ]
        for u in e.trip_update.stop_time_update:
            for ts in {u.arrival.time, u.departure.time} - {0}:
                stops.setdefault(u.stop_id, []).append((ts, e.trip_update.trip.trip_id))
    positions = {
        e.vehicle.trip.trip_id: {
            "lat": e.vehicle.position.latitude,
            "lon": e.vehicle.position.longitude,
            "bearing": e.vehicle.position.bearing,
            "speed": e.vehicle.position.speed,  # m/s: the map moves the vehicle on between reports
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
# Their stations in track order, from the same tool: {"10": [[lat, lon, name], ...]}
try:
    RAIL_STOPS = json.loads((ROOT_DIR / "rail_stops.json").read_text())
except (OSError, ValueError):
    RAIL_STOPS = {}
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
    """The rail line's track from the vehicle (or the first stop ahead) to the last stop, or None."""
    return track_ahead(RAIL_LINES.get(line), stops, vehicle) if mode in RAIL_MODES else None


def track_ahead(path, stops, vehicle=None):
    """The piece of `path` from the vehicle (or the first stop ahead) to the last stop, or None.
    `stops` are the stops still ahead, in order, as [lat, lon]."""
    if not path or len(stops) < 2:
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


def trip_path(static, line, mode, trip, todo, here):
    """(whole path, part still ahead) of a trip: the rail line's OSM track if the stops ahead (`todo`) fit it, else the
    trip's own road shape from the static GTFS (when loaded), else (None, None)."""
    ahead = rail_path(line, mode, todo, here) if line else None
    if ahead:
        # shortcut: the line's raw track, so it also runs past the end of a short-turning trip; clip it to the trip if that shows up
        return RAIL_LINES[line], ahead
    path = trip_shape(static, trip) if static and trip else None
    return path, track_ahead(path, todo, here)


def trip_route(realtime, places, trip, now):
    """The whole line of a trip, as [{name, lat, lon, passed, time}]. Stops we have no coordinates for are skipped.
    `passed`: the trip left that stop more than a minute ago. `time`: expected to arrive there (unix s, 0 when unknown)."""
    rows = [{**places[s], "passed": bool(ts and ts <= now - 60), "time": (arr or [ts])[0]} for s, ts, *arr in realtime["routes"].get(trip, []) if s in places]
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

    static = _trip_lines_cache["data"]  # road shapes only once loaded: the board never waits for the big timetable download

    def answer(vehicle, route, trip):
        coords = lambda ps: [[p["lat"], p["lon"]] for p in ps]
        here = [vehicle["lat"], vehicle["lon"]] if vehicle else None
        path, ahead = trip_path(static, line, mode, trip, coords(p for p in route or [] if not p["passed"]), here)
        # the stop point itself (the board's stop is centred on the whole station, which can be a metro hall away from the bus stop)
        stop = all_gids["place"].get(gids.get(ids[0]))
        return {"vehicle": vehicle, "route": route, "path": path, "ahead_path": ahead, "stop": stop, "poll": poll, "now": time.time(), "configured": True}

    route = first = None  # the first matched trip and its line, even when its vehicle is not reporting
    for ident, when in zip(ids, whens):
        trip = match_trip(realtime["stops"], gids.get(ident), when)
        if trip and route is None:
            first, route = trip, trip_route(realtime, all_gids["place"], trip, time.time())
        vehicle = realtime["positions"].get(trip) if trip else None
        # a vehicle that stopped reporting is not "live"
        if vehicle and time.time() - vehicle["timestamp"] <= 180:
            return answer({**vehicle, "trip": trip}, route, first)  # `trip`: the same vehicle in /lines/{id}/vehicles
    return answer(None, route, first)


# ── Vehicles of a line ────────────────────────────────────────────
# The realtime feeds name only the trip. Which line a trip belongs to is in SL's static GTFS (trips.txt -> routes.txt),
# and so is the road it takes (shapes.txt). Trafiklab's download is keyed with a quota of about 2 a day, and every server
# instance needs its own copy, so the backend never downloads it from Trafiklab: a GitHub Action (.github/workflows/static-gtfs.yml)
# fetches it twice a day and publishes the three files used here as a release asset, read from STATIC_URL.

STATIC_URL = os.environ.get("STATIC_GTFS_URL") or "https://github.com/Thebackdiamond/sltider/releases/download/static-gtfs/sl-static.zip"
STATIC_TTL = 12 * 3600
_trip_lines_cache = {"data": None, "timestamp": None}
_trip_lines_lock = asyncio.Lock()
_static_failed_at = 0.0  # a failed download is not retried for an hour


def route_mode(route_type: str) -> str:
    """SL's transport_mode for a GTFS route type (SL uses 100, 401, 700, 900, 1000); replacement buses are BUS."""
    return {1: "TRAIN", 4: "METRO", 9: "TRAM", 10: "SHIP"}.get(int(route_type or 700) // 100, "BUS")


SHAPE_STEP = 0.00013  # degrees, about 15 m: closer shape points are dropped (halves the ~3 million points, keeps every bend)


def parse_trip_lines(data: bytes) -> dict:
    """{"lines": trip id -> (line number, transport mode), "shape": trip id -> shape id, "shapes": shape id -> array of lat, lon, ...}.
    Boats, replacement buses and rail share line numbers, hence the mode."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        read = lambda name: csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8-sig"))
        routes = {r["route_id"]: (r["route_short_name"], route_mode(r.get("route_type"))) for r in read("routes.txt")}
        lines, shape_of = {}, {}
        for t in read("trips.txt"):
            if t["route_id"] in routes:
                lines[t["trip_id"]] = routes[t["route_id"]]
                if t.get("shape_id"):
                    shape_of[t["trip_id"]] = t["shape_id"]
        shapes = {}
        if "shapes.txt" in z.namelist():
            rows = csv.reader(io.TextIOWrapper(z.open("shapes.txt"), encoding="utf-8-sig"))
            head = next(rows)
            i_id, i_lat, i_lon, i_seq = (head.index(c) for c in ("shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"))
            # each shape is compacted as soon as the next begins: all 3 million raw points would need hundreds of MB.
            # shortcut: assumes the file is grouped by shape (SL's is); a split shape keeps only its last run
            cur, pts = None, []
            for r in rows:
                if r[i_id] != cur:
                    if pts:
                        shapes[cur] = _thin(pts)
                    cur, pts = r[i_id], []
                pts.append((int(r[i_seq]), float(r[i_lat]), float(r[i_lon])))
            if pts:
                shapes[cur] = _thin(pts)
        return {"lines": lines, "shape": shape_of, "shapes": shapes}


def _thin(points):
    """(sequence, lat, lon) rows -> array of lat, lon, ... without points within SHAPE_STEP of the last kept (the end is kept)."""
    points.sort()
    out = array("f")  # float32: 0.4 m at these latitudes, half the memory
    for k, (_, lat, lon) in enumerate(points):
        if out and k < len(points) - 1 and abs(lat - out[-2]) < SHAPE_STEP and abs(lon - out[-1]) < 2 * SHAPE_STEP:
            continue
        out.extend((lat, lon))
    return out


def bus_line_path(static, line, stops):
    """The longest road shape of bus `line` that the leg's `stops` ([lat, lon]) run along, or None. Only from the timetable
    when it is already loaded (the planner never starts that download); no stations: the timetable's stop times are not kept."""
    if not static or len(stops) < 2:
        return None
    by_line = static.get("by_line")
    if by_line is None:
        by_line = static["by_line"] = {}
        for trip, key in static["lines"].items():
            if sid := static["shape"].get(trip):
                by_line.setdefault(key, set()).add(sid)
    best = None
    for sid in by_line.get((line, "BUS"), ()):
        pts = static["shapes"].get(sid)
        if not pts or (best and len(pts) <= 2 * len(best)):
            continue
        path = [[round(pts[i], 5), round(pts[i + 1], 5)] for i in range(0, len(pts), 2)]
        # the two ends first: most of the line's other shapes fail there, so the full check runs rarely
        if all(_locate(path, p)[0] <= OFF_TRACK for p in (stops[0], stops[-1])) and track_ahead(path, stops):
            best = path
    return best


def trip_shape(static, trip):
    """The road a trip takes, as [[lat, lon], ...], or None."""
    pts = static["shapes"].get(static["shape"].get(trip))
    return [[round(pts[i], 5), round(pts[i + 1], 5)] for i in range(0, len(pts), 2)] if pts else None


async def _load_trip_lines():
    global _static_failed_at
    if time.time() - _static_failed_at < 3600:
        raise HTTPException(status_code=503, detail="Static GTFS failed recently")
    try:
        response = await _client.get(STATIC_URL, timeout=120, follow_redirects=True)  # GitHub release assets redirect
        if response.status_code != 200:
            raise HTTPException(status_code=502, detail="Static GTFS error")
        return await asyncio.to_thread(parse_trip_lines, response.content)
    except BaseException:  # also a cancelled request (the platform's time limit)
        _static_failed_at = time.time()
        raise


@api_router.get("/lines/{line_id}/vehicles")
async def line_vehicles(line_id: int, have: List[str] = Query([], description="Shape ids the client already has"), cached_only: bool = False):
    """Every reporting vehicle of a line, each with its trip's stops and road shape id. Rail on its OSM track has no shape
    (the track comes with /lines/{id}). `shapes` holds each shape once, except those in `have`: they rarely change.
    `cached_only`: no vehicles rather than start the timetable download (the departure map: each tap must not spend the ~2 a day)."""
    line = next((l for l in await get_cached_lines() if l["id"] == line_id), None)
    if not line:
        raise HTTPException(status_code=404, detail="Unknown line")
    if not os.environ.get("TRAFIKLAB_RT_KEY"):
        return {"configured": False, "vehicles": []}
    if cached_only and not _trip_lines_cache["data"]:
        return {"configured": True, "vehicles": [], "shapes": {}, "now": time.time()}
    realtime, static, all_gids = await asyncio.gather(
        cached(_realtime_cache, _realtime_lock, RT_TTL, _load_realtime),
        cached(_trip_lines_cache, _trip_lines_lock, STATIC_TTL, _load_trip_lines),
        cached(_gids_cache, _gids_lock, 86400, _load_gids),
    )
    # placing each stop on each vehicle's road takes ~15 ms a vehicle: done once per line and realtime refresh, not per viewer
    hit = _line_vehicles_cache.get(line_id)
    if not hit or hit[0] is not realtime:
        hit = _line_vehicles_cache[line_id] = (realtime, *_place_line_vehicles(line, realtime, static, all_gids))
    _, vehicles, shapes = hit
    return {"configured": True, "vehicles": vehicles, "shapes": {s: p for s, p in shapes.items() if s not in have}, "now": time.time()}


_line_vehicles_cache: dict = {}  # line id -> (the realtime data it was built from, vehicles, shapes); bounded by the number of lines


def _place_line_vehicles(line, realtime, static, all_gids):
    """(vehicles, shape id -> path) of the line's reporting vehicles."""
    key = (line["line"], line["transport_mode"])
    now = time.time()
    track = RAIL_LINES.get(line["line"])
    vehicles, shapes = [], {}
    for trip, v in realtime["positions"].items():
        if static["lines"].get(trip) != key or now - v["timestamp"] > 180:  # not this line, or stopped reporting
            continue
        route = trip_route(realtime, all_gids["place"], trip, now)
        todo = [[p["lat"], p["lon"]] for p in route if not p["passed"]]
        path, ahead = trip_path(static, line["line"], line["transport_mode"], trip, todo, [v["lat"], v["lon"]])
        sid = static["shape"].get(trip) if path and path is not track else None
        if sid:
            shapes[sid] = path
        vehicles.append({**v, "id": trip, "route": route, "ahead_path": ahead, "shape": sid})
    return vehicles, shapes


# ── App setup ────────────────────────────────────────────────────

app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.environ.get("CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)


