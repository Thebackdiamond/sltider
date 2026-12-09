"""Build backend/rail_lines.json: the track of every SL rail line, from OpenStreetMap, and rail_stops.json: its stations.

Run by hand when lines change (a few times a year):  python backend/tools/build_rail_lines.py  (--stops: stations only)
The app never calls Overpass itself: the public servers are often at capacity.

Data: (c) OpenStreetMap contributors, ODbL. The map already shows the attribution.
Output: {"10": [[lat, lon], ...], ...}  one path per line designation (the one SL shows on the board).
Stations come from SL's stop points (OSM's stop lists are incomplete): those of the line's kind within STOP_M of its track,
in track order -> rail_stops.json {"10": [[lat, lon, name], ...], ...}.
"""
import json
import math
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
# Rail only: buses have many stops, so the straight line between stops is good enough.
REFS = "7|10|11|12|13|14|17|18|19|21|25|26|27|28|29|30|31|40|41|42X|43|43X|44|48"
QUERY = f"""[out:json][timeout:120];
area["ISO3166-2"="SE-AB"]->.a;
(
  rel["route"~"^(subway|light_rail|tram|train)$"]["ref"~"^({REFS})$"](area.a);
  rel["disused:route"="train"]["ref"~"^({REFS})$"](area.a);  // e.g. 44 is tagged disused but shares track with live lines
);
out geom;"""
OUT = Path(__file__).resolve().parent.parent / "rail_lines.json"
TOLERANCE_M = 4  # simplify: drop points closer than this to the line they sit on
STOPS_OUT = OUT.with_name("rail_stops.json")
STOP_POINTS = "https://transport.integration.sl.se/v1/stop-points"
STOP_M = 60  # a platform this close to the track is a stop of the line
END_M = 150  # at either end of the track: OSM's track can stop short of the last platform (Kungsträdgården)
# stop areas on the track that no train stops at: depots, Kymlinge (never opened), Djurgården's tram loops.
# shortcut: a hand list, check the printed stops after a rebuild
NOT_STOPS = re.compile(r"uppställning|^Kymlinge|slingan$")
METRO = {"10", "11", "13", "14", "17", "18", "19"}
STATION_TYPE = {"METRO": "METROSTN", "TRAIN": "RAILWSTN", "TRAM": "TRAMSTN"}


def fetch(query, rounds=6):
    wait = 5
    for _ in range(rounds):
        for url in SERVERS:
            req = urllib.request.Request(
                url,
                data=urllib.parse.urlencode({"data": query}).encode(),
                headers={"User-Agent": "transit-app-prototype/0.1", "Accept": "application/json"},
            )
            try:
                with urllib.request.urlopen(req, timeout=180) as r:
                    return json.load(r)
            except urllib.error.HTTPError as exc:
                if exc.code == 400:
                    raise SystemExit(f"bad query: {exc.read()[:300]!r}")  # retrying will not help
                print("failed:", url.split("/")[2], exc.code, file=sys.stderr)
            except Exception as exc:  # busy servers answer 502 or an HTML page
                print("failed:", url.split("/")[2], str(exc)[:60], file=sys.stderr)
        time.sleep(wait)
        wait *= 2
    raise SystemExit("every Overpass server failed")


def metres(a, b):
    dy = (b[0] - a[0]) * 111_320
    dx = (b[1] - a[1]) * 111_320 * math.cos(math.radians(a[0]))
    return math.hypot(dx, dy)


def length(path):
    return sum(metres(a, b) for a, b in zip(path, path[1:]))


def stitch(ways):
    """Join ways that share an end node into longer paths. Returns the paths, longest first."""
    paths = [list(w) for w in ways if len(w) > 1]
    merged = True
    while merged:
        merged = False
        for i in range(len(paths)):
            for j in range(len(paths)):
                if i == j:
                    continue
                a, b = paths[i], paths[j]
                if a[-1] == b[0]:
                    joined = a + b[1:]
                elif a[-1] == b[-1]:
                    joined = a + b[::-1][1:]
                elif a[0] == b[0]:
                    joined = a[::-1] + b[1:]
                elif a[0] == b[-1]:
                    joined = b + a[1:]
                else:
                    continue
                paths = [p for k, p in enumerate(paths) if k not in (i, j)] + [joined]
                merged = True
                break
            if merged:
                break
    return sorted(paths, key=length, reverse=True)


def simplify(path, tol=TOLERANCE_M):
    """Douglas-Peucker."""
    if len(path) < 3:
        return path
    a, b = path[0], path[-1]
    worst, at = 0.0, 0
    for i in range(1, len(path) - 1):
        d = dist_to_segment(path[i], a, b)
        if d > worst:
            worst, at = d, i
    if worst <= tol:
        return [a, b]
    return simplify(path[: at + 1], tol)[:-1] + simplify(path[at:], tol)


def dist_to_segment(p, a, b):
    ky = 111_320
    kx = 111_320 * math.cos(math.radians(p[0]))
    ax, ay, bx, by, px, py = a[1] * kx, a[0] * ky, b[1] * kx, b[0] * ky, p[1] * kx, p[0] * ky
    dx, dy = bx - ax, by - ay
    t = 0 if dx == dy == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def kind(ref):
    return "METRO" if ref in METRO else "TRAIN" if int(ref.rstrip("X")) >= 40 else "TRAM"


def stations_along(path, platforms):
    """[lat, lon, name] of each station with a platform within STOP_M of the path (END_M of its ends), ordered along it."""
    found = {}  # station name -> (track piece, metres into it, lat, lon): pieces are long, so two stations can share one
    for p in platforms:
        pt, name = (p["lat"], p["lon"]), p["stop_area"]["name"]
        d, i = min((dist_to_segment(pt, a, b), i) for i, (a, b) in enumerate(zip(path, path[1:])))
        near = d <= STOP_M or min(metres(pt, path[0]), metres(pt, path[-1])) <= END_M
        at = (i, metres(path[i], pt))
        if near and not NOT_STOPS.search(name) and (name not in found or at < found[name][:2]):
            found[name] = (*at, round(p["lat"], 5), round(p["lon"], 5))
    return [[lat, lon, name] for name, (_, _, lat, lon) in sorted(found.items(), key=lambda kv: kv[1])]


def main():
    elements = fetch(QUERY)["elements"]
    best = {}  # ref -> (paths, name)
    for rel in elements:
        tags = rel.get("tags", {})
        if (tags.get("route") or tags.get("disused:route")) == "train" and tags.get("network") not in ("SL", "Storstockholms Lokaltrafik"):
            continue  # SJ and regional trains share a few numbers
        ways = [
            [(p["lat"], p["lon"]) for p in m["geometry"]]
            for m in rel["members"]
            if m["type"] == "way" and m.get("role", "") in ("", "forward", "backward") and m.get("geometry")
        ]
        paths = stitch(ways)
        if not paths:
            continue
        ref = tags["ref"]
        # both directions run on the same track: keep whichever came out most complete
        if ref not in best or length(paths[0]) > length(best[ref][0][0]):
            best[ref] = (paths, tags.get("name", ""))

    out = {}
    for ref in sorted(best, key=lambda r: (len(r), r)):
        paths, name = best[ref]
        main_path = simplify(paths[0])
        gaps = [round(length(p)) for p in paths[1:] if length(p) > 200]
        print(f"{ref:>4}  {len(main_path):4} pts  {round(length(paths[0]) / 1000, 1):5} km  loose pieces over 200 m: {gaps}  {name}")
        out[ref] = [[round(lat, 5), round(lon, 5)] for lat, lon in main_path]
    OUT.write_text(json.dumps(out, separators=(",", ":")))
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB, {len(out)} lines)")
    write_stops(out)


def write_stops(tracks):
    with urllib.request.urlopen(STOP_POINTS, timeout=60) as r:
        points = [p for p in json.load(r) if p.get("type") == "PLATFORM"]
    stops = {}
    for ref, path in tracks.items():
        stops[ref] = stations_along(path, [p for p in points if p["stop_area"]["type"] == STATION_TYPE[kind(ref)]])
        print(f"{ref:>4}  {len(stops[ref]):3} stops  {stops[ref][0][2] if stops[ref] else ''} - {stops[ref][-1][2] if stops[ref] else ''}")
    STOPS_OUT.write_text(json.dumps(stops, ensure_ascii=False, separators=(",", ":")))
    print(f"wrote {STOPS_OUT}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--stops"]:  # only the stations, on the tracks already saved
        write_stops(json.loads(OUT.read_text()))
    else:
        main()
