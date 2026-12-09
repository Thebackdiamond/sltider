"""Build stop-index.json.gz, every scheduled departure per stop for the next DAYS days, from SL's static GTFS zip.

Run by .github/workflows/static-gtfs.yml on the zip it downloads:  python backend/tools/build_stop_index.py sl.zip out.json.gz
Never download sl.zip from Trafiklab to try this (about 2 downloads a day for the whole app).

Output: {"from": "20261209", "days": 7,
         "dates": [["20261209", "20261210", ...], ...],                # distinct sets of service days
         "stops": {"9021001000000000": [["07:05", "4", "Radiohuset", 0], ...]}}  # time, line, headsign, dates index
Stops are keyed by parent_station (the station or stop area), so all its platforms are in one list, sorted by time.
Times are GTFS times: past midnight they go on (25:10 is 01:10 the next day, on the service day listed).
"""
import csv
import gzip
import io
import json
import sys
import zipfile
from collections import defaultdict
from datetime import date, timedelta

DAYS = 7


def rows(z, name):
    if name not in z.namelist():
        return
    yield from csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8-sig"))


def service_days(z, window):
    """service_id -> the days in window it runs, from calendar.txt (weekly) and calendar_dates.txt (1 adds, 2 removes)."""
    days = defaultdict(set)
    weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    for r in rows(z, "calendar.txt"):
        for d in window:
            if r["start_date"] <= d.strftime("%Y%m%d") <= r["end_date"] and r[weekdays[d.weekday()]] == "1":
                days[r["service_id"]].add(d.strftime("%Y%m%d"))
    wanted = {d.strftime("%Y%m%d") for d in window}
    for r in rows(z, "calendar_dates.txt"):
        if r["date"] in wanted:
            (days[r["service_id"]].add if r["exception_type"] == "1" else days[r["service_id"]].discard)(r["date"])
    return days


def build(z, start, days=DAYS):
    window = [start + timedelta(n) for n in range(days)]
    service = service_days(z, window)
    parent = {r["stop_id"]: r.get("parent_station") or r["stop_id"] for r in rows(z, "stops.txt")}
    lines = {r["route_id"]: r["route_short_name"] for r in rows(z, "routes.txt")}
    date_sets, trips = {}, {}  # frozenset of days -> index; trip_id -> (line, headsign, index)
    for t in rows(z, "trips.txt"):
        active = frozenset(service.get(t["service_id"], ()))
        if active:
            trips[t["trip_id"]] = (lines.get(t["route_id"], ""), t.get("trip_headsign", ""), date_sets.setdefault(active, len(date_sets)))
    stops = defaultdict(set)  # a set: trips that differ only by trip_id collapse into one departure
    for r in rows(z, "stop_times.txt"):
        trip = trips.get(r["trip_id"])
        if trip and r.get("pickup_type") != "1":  # 1: no boarding here, e.g. the last stop
            line, headsign, idx = trip
            stops[parent.get(r["stop_id"], r["stop_id"])].add((r["departure_time"][:-3].zfill(5), line, r.get("stop_headsign") or headsign, idx))
    return {
        "from": start.strftime("%Y%m%d"),
        "days": days,
        "dates": [sorted(s) for s, _ in sorted(date_sets.items(), key=lambda kv: kv[1])],
        "stops": {s: [list(d) for d in sorted(deps)] for s, deps in stops.items()},
    }


if __name__ == "__main__":
    src, out = sys.argv[1], sys.argv[2]
    with zipfile.ZipFile(src) as z:
        index = build(z, date.today())
    with gzip.open(out, "wt", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(index['stops'])} stops, {sum(map(len, index['stops'].values()))} departures, {len(index['dates'])} date sets")
