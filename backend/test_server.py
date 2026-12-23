import asyncio
import time
from datetime import datetime, timedelta, timezone

import httpx
import pytest

import server


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Tests never reach SL or Trafiklab (keyed quotas): a test that needs answers fakes server._client itself."""
    class Offline:
        async def get(self, url, *a, **k):
            raise AssertionError(f"test tried to call {url}")
    monkeypatch.setattr(server, "_client", Offline())


def test_search_ranking():
    assert server.score_match("sodermalm", "Södermalmstorg") > 0
    assert server.score_match("slussen", "Slussen") == 1000
    assert any(n == "Tekniska högskolan" for n, _ in server.match_synonyms("kth"))


def test_display_time():
    now = datetime.now(timezone.utc)
    assert server.calculate_display_time((now - timedelta(minutes=1)).isoformat()) == "Nu"
    assert server.calculate_display_time((now + timedelta(minutes=5, seconds=30)).isoformat()) == "5 min"
    assert server.calculate_display_time(None) == "?"


def test_format_time_converts_any_offset():
    assert server.format_time("2026-01-15T10:00:00Z") == "11:00"  # winter: UTC+1
    assert server.format_time("2026-07-15T10:00:00+00:00") == "12:00"  # summer: UTC+2
    assert server.format_time("2026-07-15T12:00:00+02:00") == "12:00"


def test_stale_cache_used_when_sl_is_down(monkeypatch):
    server._sites_cache.update(data=[{"id": 1}], timestamp=0)  # expired

    class Down:
        async def get(self, *a, **k):
            raise server.httpx.ConnectTimeout("down")

    monkeypatch.setattr(server, "_client", Down())
    assert asyncio.run(server.get_cached_sites()) == [{"id": 1}]


def test_failed_refresh_is_not_retried_by_every_caller():
    cache, calls = {"data": [1], "timestamp": 0}, []

    async def load():
        calls.append(1)
        await asyncio.sleep(0.05)
        raise RuntimeError("down")

    async def many():
        lock = asyncio.Lock()
        return await asyncio.gather(*(server.cached(cache, lock, 600, load) for _ in range(5)))

    assert asyncio.run(many()) == [[1]] * 5 and len(calls) == 1


def test_hubs_outrank_small_stops():
    assert server.size_boost({"stop_areas": [1] * 5}) > server.size_boost({"stop_areas": [1]})
    assert server.size_boost({}) == 0
    assert server.size_boost({"stop_areas": [1] * 11}) == server.size_boost({"stop_areas": [1] * 10})  # capped


def test_trip_leg_carries_route_shape(monkeypatch):
    leg = {
        "origin": {"coord": [59.0, 18.0]}, "destination": {"coord": [59.1, 18.1]},
        "transportation": {"disassembledName": "10", "product": {"name": "Tunnelbana"}},
        "coords": [[59.0, 18.0], [59.05, 18.05], [59.1, 18.1]],
        "stopSequence": [{"name": "A", "coord": [59.0, 18.0]}, {"name": "B", "coord": [59.1, 18.1]}],
    }

    class Resp:
        status_code = 200
        def json(self):
            return {"journeys": [{"legs": [leg]}]}

    class Client:
        async def get(self, *a, **k):
            return Resp()

    monkeypatch.setattr(server, "_client", Client())
    got = asyncio.run(server.plan_trip("a", "b", None, None, "departure", None)).trips[0].legs[0]
    assert len(got.path) == 3 and [s.name for s in got.stops] == ["A", "B"]


def test_match_trip():
    stops = {"S": [(1000, "a"), (1010, "a"), (1100, "b"), (3000, "c")]}
    assert server.match_trip(stops, "S", 1005) == "a"
    assert server.match_trip(stops, "S", 1090) == "b"
    assert server.match_trip(stops, "S", 2000) is None  # nothing near
    assert server.match_trip(stops, "X", 1000) is None  # unknown stop
    assert server.match_trip({"S": [(1000, "a"), (1010, "b")]}, "S", 1005) is None  # too close to call


def test_trip_route_keeps_the_whole_line_and_marks_passed_stops():
    places = {"A": {"name": "A", "lat": 1, "lon": 2}, "C": {"name": "C", "lat": 3, "lon": 4}}
    realtime = {"routes": {"t": [("A", 1000), ("B", 1100), ("C", 1200)]}}  # B has no coordinates: skipped
    flags = lambda now: [(p["name"], p["passed"]) for p in server.trip_route(realtime, places, "t", now=now)]
    assert flags(900) == [("A", False), ("C", False)]
    assert server.trip_route(realtime, places, "other", now=900) == []
    assert flags(1100) == [("A", True), ("C", False)]  # A is behind us: still on the line, but passed

    # a stop without a time between two passed stops is behind us too
    places["B"] = {"name": "B", "lat": 2, "lon": 3}
    realtime = {"routes": {"t": [("A", 1000), ("B", 0), ("C", 1200)]}}
    assert [(p["name"], p["passed"]) for p in server.trip_route(realtime, places, "t", now=1300)] == [("A", True), ("B", True), ("C", True)]


def test_poll_interval_slows_down_with_distance():
    assert server.poll_interval([1050, 5000], 1000) == 15  # next one is under 2 min away
    assert server.poll_interval([1300], 1000) == 30
    assert server.poll_interval([2000], 1000) == 60
    assert server.poll_interval([9000], 1000) == 120
    assert server.poll_interval([900], 1000) == 15  # already past: the vehicle is on its way


def test_departures_are_cached_per_stop(monkeypatch):
    calls = []

    async def fake_fetch(site_id, forecast):
        calls.append(site_id)
        return server.DeparturesResponse(site_id=site_id, site_name="X", departures=[])

    monkeypatch.setattr(server, "_fetch_departures", fake_fetch)
    server._dep_cache.clear()

    async def run():
        await asyncio.gather(*(server.get_departures("1", 60) for _ in range(5)))  # at the same time
        await server.get_departures("1", 60)  # right after
        await server.get_departures("2", 60)  # another stop

    asyncio.run(run())
    assert calls == ["1", "2"]


def test_search_does_not_wait_for_a_cold_stop_list(monkeypatch):
    async def slow_sites():
        await asyncio.sleep(5)
        return []

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"locations": [{"id": "g1", "name": "Slussen", "disassembledName": "Slussen",
                                   "properties": {"stopId": "180009192"}, "coord": [59.3, 18.0], "matchQuality": 900}]}

    class FakeClient:
        async def get(self, *a, **k):
            return FakeResponse()

    monkeypatch.setattr(server, "get_cached_sites", slow_sites)
    monkeypatch.setattr(server, "_client", FakeClient())
    monkeypatch.setattr(server, "LOCAL_WAIT", 0.05)
    started = time.time()
    results = asyncio.run(server.search_stops("slussen", places=False))
    assert time.time() - started < 2
    assert [r.id for r in results] == ["9192"]
    assert ("slussen", False) not in server._search_cache  # a degraded answer is not kept


def test_stop_finder_site_id_comes_from_global_id(monkeypatch):
    async def no_sites():
        return []

    class FakeResponse:
        status_code = 200

        def json(self):  # SL's real answers: stopId of "Tcentralen" names area 9004, the site is 9001;
            # the Arlanda stop has another operator's global id, so its stopId is kept
            return {"locations": [
                {"id": "9091001001009001", "name": "Stockholm, Tcentralen", "disassembledName": "Tcentralen",
                 "properties": {"stopId": "18009004"}, "coord": [59.3, 18.0], "matchQuality": 900},
                {"id": "9021001057308000", "name": "Sigtuna, Arlanda terminal 5 buss", "disassembledName": "Arlanda terminal 5 buss",
                 "properties": {"stopId": "18100138"}, "coord": [59.6, 17.9], "matchQuality": 800}]}

    class FakeClient:
        async def get(self, *a, **k):
            return FakeResponse()

    monkeypatch.setattr(server, "get_cached_sites", no_sites)
    monkeypatch.setattr(server, "_client", FakeClient())
    monkeypatch.setattr(server, "_search_cache", {})
    assert [r.id for r in asyncio.run(server.search_stops("tcentralen", places=False))] == ["9001", "100138"]


def test_search_is_cached_per_query(monkeypatch):
    calls = []

    async def sites():
        calls.append(1)
        return [{"id": 1, "name": "Odenplan", "stop_areas": []}]

    class Down:
        async def get(self, *a, **k):
            raise server.httpx.ConnectTimeout("down")

    server._search_cache.clear()
    monkeypatch.setattr(server, "get_cached_sites", sites)
    monkeypatch.setattr(server, "_client", Down())
    first = asyncio.run(server.search_stops("Odenplan", places=False))
    assert asyncio.run(server.search_stops(" odenplan ", places=False)) is first and len(calls) == 1
    server._search_cache.clear()


def test_leg_mode_from_product_name():
    assert [server.leg_mode(n) for n in ("Tunnelbana", "Buss", "Pendeltåg", "Spårvagn", "Färja", "Roslagsbanan", "")] == [
        "METRO", "BUS", "TRAIN", "TRAM", "SHIP", "OTHER", "OTHER"]


def test_journey_without_legs_is_dropped():
    assert server.parse_journey({"legs": []}) is None


def test_journey_names_and_same_station_walk():
    addr = {"name": "Drottninggatan 5, Stockholm", "disassembledName": "Drottninggatan 5", "type": "singlehouse",
            "parent": {"name": "Stockholm", "type": "locality"}}
    stop = {"name": "x", "type": "platform", "properties": {"platform": "1", "platformName": "2"},
            "parent": {"name": "T-Centralen, Stockholm", "disassembledName": "T-Centralen", "type": "stop"}}
    bus = {"disassembledName": "14", "product": {"name": "Tunnelbana"}, "destination": {"name": "Mörby"}}
    trip = server.parse_journey({"legs": [
        {"origin": addr, "destination": stop, "duration": 120, "distance": 150},
        {"origin": stop, "destination": stop, "duration": 60},
        {"origin": stop, "destination": addr, "duration": 60, "transportation": bus},
    ]})
    assert [(l.origin, l.destination) for l in trip.legs] == [
        ("Drottninggatan 5", "T-Centralen"), ("T-Centralen", "Drottninggatan 5")]
    assert trip.legs[0].distance_m == 150 and trip.legs[1].direction == "Mörby"
    assert trip.legs[1].platform == "2" and trip.legs[0].platform is None


def test_search_query_is_bounded():
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    assert client.get("/api/stops/search", params={"q": "x" * 61}).status_code == 422


def test_rail_path_cuts_the_track_between_vehicle_and_last_stop(monkeypatch):
    track = [[59.0, 18.0], [59.0, 18.1], [59.0, 18.2]]
    monkeypatch.setitem(server.RAIL_LINES, "99", track)
    stops = [[59.0003, 18.05], [59.0003, 18.15]]  # a few metres off the track, as real stops are

    piece = server.rail_path("99", "METRO", stops)
    assert piece[0][1] == pytest.approx(18.05, abs=1e-3) and piece[-1][1] == pytest.approx(18.15, abs=1e-3)
    assert [59.0, 18.1] in piece  # the bend between them is kept

    back = server.rail_path("99", "METRO", stops[::-1])  # other direction: same track, reversed
    assert back == piece[::-1]

    with_vehicle = server.rail_path("99", "METRO", stops, vehicle=[59.0, 18.12])
    assert with_vehicle[0][1] == pytest.approx(18.12, abs=1e-3)  # starts where the vehicle is

    assert server.rail_path("99", "BUS", stops) is None  # buses reuse line numbers
    assert server.rail_path("98", "METRO", stops) is None  # unknown line
    assert server.rail_path("99", "METRO", [[59.1, 18.05], [59.1, 18.15]]) is None  # stops are not on this track
    assert server.rail_path("99", "METRO", stops[:1]) is None
    detour = [[59.0003, 18.05], [59.0003, 18.15], [59.0003, 18.02]]  # goes back: not one run along the track
    assert server.rail_path("99", "METRO", detour) is None
    assert server.rail_path("99", "METRO", [[59.0003, 18.05], [59.05, 18.1], [59.0003, 18.15]]) is None  # a stop far off


def test_rail_lines_file_is_sane():
    expected = {"7", "10", "11", "12", "13", "14", "17", "18", "19", "21", "25", "26", "27", "28", "29",
                "30", "31", "40", "41", "43", "48"}
    assert expected <= set(server.RAIL_LINES)
    for line, path in server.RAIL_LINES.items():
        assert len(path) >= 2, line
        assert all(58.5 < lat < 60.2 and 16.8 < lon < 19.2 for lat, lon in path), line  # Stockholm region
        assert all(server._locate(path, p)[0] < 1 for p in path[:: max(1, len(path) // 10)]), line  # self-consistent
    assert set(server.RAIL_STOPS) == set(server.RAIL_LINES)
    names = lambda line: [s[2] for s in server.RAIL_STOPS[line]]
    assert (names("13")[0], names("13")[-1]) == ("Ropsten", "Norsborg")  # ends included
    assert names("18").index("Rådmansgatan") < names("18").index("Hötorget")  # in track order, also on one long straight piece
    assert all(len(stops) >= 5 for stops in server.RAIL_STOPS.values())


def test_vehicle_answer_carries_the_stop_point_position(monkeypatch):
    # a transfer station: the board's stop is the whole station, /vehicle names the bus stop itself
    from fastapi.testclient import TestClient

    monkeypatch.setenv("TRAFIKLAB_RT_KEY", "x")
    gids = {"point": {10045: "G1"}, "platform": {}, "place": {"G1": {"name": "Värtavägen", "lat": 59.34, "lon": 18.1}}}
    realtime = {"stops": {}, "positions": {}, "routes": {}}

    async def fake_cached(cache, lock, ttl, load):
        return gids if load is server._load_gids else realtime

    monkeypatch.setattr(server, "cached", fake_cached)
    r = TestClient(server.app).get("/api/vehicle", params={"at": "2026-01-15T10:00:00+01:00", "stop_point_id": 10045})
    assert r.json()["stop"] == {"name": "Värtavägen", "lat": 59.34, "lon": 18.1}


def _fake_departures(monkeypatch):
    """SL answers for a site that holds a metro station (Karlaplan) and a bus terminal (Värtavägen)."""
    class FakeResponse:
        status_code = 200

        def json(self):
            return {"departures": [{
                "line": {"designation": "4", "transport_mode": "BUS", "group_of_lines": "Blåbuss"},
                "destination": "Radiohuset", "display": "3 min", "scheduled": "2026-01-15T10:00:00",
                "expected": "2026-01-15T10:00:00", "state": "EXPECTED",
                "stop_area": {"name": "Karlaplan"}, "stop_point": {"id": 10045}, "deviations": [],
                "direction_code": 2,
            }]}

    class FakeClient:
        async def get(self, *a, **k):
            return FakeResponse()

    monkeypatch.setattr(server, "_client", FakeClient())


def test_board_is_named_after_the_site_and_keeps_the_line_group(monkeypatch):
    _fake_departures(monkeypatch)
    monkeypatch.setitem(server._sites_cache, "data", [{"id": 1115, "name": "Värtavägen"}])
    monkeypatch.setitem(server._sites_cache, "timestamp", time.time())
    board = asyncio.run(server._fetch_departures("1115", 60))
    assert board.site_name == "Värtavägen"  # not the first departure's stop area
    assert board.departures[0].line_group == "Blåbuss"
    assert board.departures[0].direction_code == 2


def test_board_keeps_later_runs_of_a_cancelled_line_past_the_cap(monkeypatch):
    def run(minute, line, state="EXPECTED", destination="Hagsätra"):
        return {"line": {"designation": line, "transport_mode": "METRO"}, "destination": destination, "direction_code": 2,
                "scheduled": f"2026-01-15T10:{minute:02}:00", "state": state, "stop_area": {"name": "Gullmarsplan"}}
    runs = [run(0, "19", "CANCELLED")] + [run(m, "17", destination="Skarpnäck") for m in range(1, 31)] + [run(40, "19"), run(41, "18")]

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"departures": runs}

    class FakeClient:
        async def get(self, *a, **k):
            return FakeResponse()

    monkeypatch.setattr(server, "_client", FakeClient())
    monkeypatch.setattr(server, "RAIL_STOPS", {"19": [[0, 0, n] for n in ("Gullmarsplan", "Globen", "Hagsätra")]})
    board = asyncio.run(server._fetch_departures("9189", 60))
    assert [d.line for d in board.departures[30:]] == ["19"]
    assert board.departures[30].ahead == 2
    assert board.departures[1].ahead is None  # line without a station list


def test_board_caps_each_mode_separately(monkeypatch):
    def run(minute, mode):
        return {"line": {"designation": "1", "transport_mode": mode}, "destination": "X", "direction_code": 1,
                "scheduled": f"2026-01-15T10:{minute:02}:00", "state": "EXPECTED"}
    runs = [run(m, "BUS") for m in range(40)] + [run(50, "METRO")]

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"departures": runs}

    class FakeClient:
        async def get(self, *a, **k):
            return FakeResponse()

    monkeypatch.setattr(server, "_client", FakeClient())
    board = asyncio.run(server._fetch_departures("1", 60))
    modes = [d.transport_mode for d in board.departures]
    assert modes.count("BUS") == 30 and modes[-1] == "METRO"  # buses no longer crowd the metro out


def test_board_does_not_wait_for_a_cold_site_list(monkeypatch):
    _fake_departures(monkeypatch)
    monkeypatch.setitem(server._sites_cache, "data", None)
    monkeypatch.setitem(server._sites_cache, "timestamp", None)

    async def slow_sites():
        await asyncio.sleep(5)
        return []

    monkeypatch.setattr(server, "get_cached_sites", slow_sites)
    started = time.time()
    board = asyncio.run(server._fetch_departures("1115", 60))
    assert time.time() - started < 2
    assert board.site_name == "Karlaplan"  # no site list yet: the old fallback


def test_vehicle_sends_the_whole_track_and_the_part_ahead(monkeypatch):
    from datetime import datetime, timezone
    from fastapi.testclient import TestClient

    monkeypatch.setenv("TRAFIKLAB_RT_KEY", "x")
    track = [[59.0, 18.0], [59.0, 18.1], [59.0, 18.2]]
    monkeypatch.setitem(server.RAIL_LINES, "99", track)
    place = lambda lon: {"name": f"S{lon}", "lat": 59.0003, "lon": lon}  # a few metres off the track, as real stops are
    gids = {"point": {7: "G1"}, "platform": {}, "place": {"G0": place(18.0), "G1": place(18.05), "G2": place(18.15)}}
    due = int(time.time()) + 120
    realtime = {
        "stops": {"G1": [(due, "trip")]},
        "positions": {"trip": {"lat": 59.0, "lon": 18.06, "bearing": 90, "timestamp": time.time()}},
        "routes": {"trip": [("G0", due - 600), ("G1", due), ("G2", due + 300)]},
    }

    async def fake_cached(cache, lock, ttl, load):
        return gids if load is server._load_gids else realtime

    monkeypatch.setattr(server, "cached", fake_cached)
    monkeypatch.setitem(server._trip_lines_cache, "data", None)  # timetable not loaded yet
    client = TestClient(server.app)
    params = {"at": datetime.fromtimestamp(due, timezone.utc).isoformat(), "stop_point_id": 7, "line": "99", "mode": "METRO"}
    r = client.get("/api/vehicle", params=params).json()
    assert [(p["lon"], p["passed"]) for p in r["route"]] == [(18.0, True), (18.05, False), (18.15, False)]
    assert r["path"] == track  # the whole line, faded on the map
    assert r["ahead_path"][0][1] == pytest.approx(18.06, abs=1e-3) and r["ahead_path"][-1][1] == pytest.approx(18.15, abs=1e-3)
    bus = client.get("/api/vehicle", params={**params, "mode": "BUS"}).json()  # buses reuse line numbers: no track
    assert bus["path"] is None and bus["ahead_path"] is None

    road = [[59.0, 18.0], [59.001, 18.1], [59.0, 18.2]]  # the trip's road shape, once the timetable is loaded
    flat = server.array("f", [c for p in road for c in p])
    monkeypatch.setitem(server._trip_lines_cache, "data", {"lines": {}, "shape": {"trip": "s"}, "shapes": {"s": flat}})
    bus = client.get("/api/vehicle", params={**params, "mode": "BUS"}).json()
    assert bus["path"] == road
    assert bus["ahead_path"][0][1] == pytest.approx(18.06, abs=1e-3) and [59.001, 18.1] in bus["ahead_path"]
    assert client.get("/api/vehicle", params=params).json()["path"] == track  # rail on its track keeps the track


def test_nearby_flags_metro_and_rail_stops(monkeypatch):
    from fastapi.testclient import TestClient

    sites = [
        {"id": 1, "name": "Bus stop", "lat": 59.0, "lon": 18.0, "stop_areas": [10]},
        {"id": 2, "name": "Metro", "lat": 59.001, "lon": 18.0, "stop_areas": [20]},
    ]

    async def fake_sites():
        return sites

    async def fake_cached(cache, lock, ttl, load):
        return {"area": {10: "BUSTERM", 20: "METROSTN"}}

    monkeypatch.setattr(server, "get_cached_sites", fake_sites)
    monkeypatch.setattr(server, "cached", fake_cached)
    stops = TestClient(server.app).get("/api/nearby", params={"lat": 59.0, "lon": 18.0}).json()["stops"]
    assert [(s["name"], s["rail"]) for s in stops] == [("Bus stop", False), ("Metro", True)]


def test_trip_marks_blue_bus_legs(monkeypatch):
    legs = [{"transportation": {"product": {"name": "Buss"}, "disassembledName": n}} for n in ("4", "53")]

    class Resp:
        status_code = 200
        def __init__(self, body):
            self.body = body
        def json(self):
            return self.body

    class Client:
        async def get(self, url, *a, **k):
            return Resp({"journeys": [{"legs": legs}]})

    monkeypatch.setattr(server, "_client", Client())
    got = asyncio.run(server.plan_trip("a", "b", None, None, "departure", None)).trips[0].legs
    assert [l.line_group for l in got] == ["Blåbuss", None]


def test_short_site_id_is_planned_as_global_id():
    assert server.global_stop_id("9001") == "9091001000009001"
    assert server.global_stop_id("221") == "9091001000000221"
    assert server.global_stop_id("9091001000009001") == "9091001000009001"
    assert server.global_stop_id("Sveavägen 1") == "Sveavägen 1"


def test_trips_fetches_a_second_batch_after_the_first_three(monkeypatch):
    def journey(dep):  # dep: "HH:MM" Stockholm, winter time
        h, m = map(int, dep.split(":"))
        iso = f"2026-12-08T{h - 1:02d}:{m:02d}:00Z"
        return {"legs": [{"origin": {"departureTimePlanned": iso}, "destination": {"arrivalTimePlanned": iso},
                          "transportation": {"disassembledName": "10", "product": {"name": "Tunnelbana"}}}]}

    batches = {"1800": ["18:00", "18:05", "18:10"], "1811": ["18:10", "18:15", "18:20", "18:25"]}
    sent = []

    class Resp:
        status_code = 200
        def __init__(self, body):
            self.body = body
        def json(self):
            return self.body

    class Client:
        async def get(self, url, params=None, **k):
            sent.append(params)
            return Resp({"journeys": [journey(t) for t in batches[params.get("itd_time")]]})

    monkeypatch.setattr(server, "_client", Client())
    got = asyncio.run(server.plan_trip("a", "b", "2026-12-08", "18:00", "departure", None)).trips
    assert [t.departure_time for t in got] == ["18:00", "18:05", "18:10", "18:15", "18:20", "18:25"]
    assert sent[1]["itd_date"] == "20261208" and sent[1]["itd_trip_date_time_dep_arr"] == "dep"


def test_trips_keep_only_the_chosen_modes(monkeypatch):
    def leg(product, line):
        return {"transportation": {"product": {"name": product}, "disassembledName": line}}
    walk = {"transportation": {"product": {"name": "footpath"}}, "origin": {"name": "A"}, "destination": {"name": "B"}}
    journeys = [{"legs": [walk, leg("Buss", "4")]}, {"legs": [leg("Tunnelbana", "13")]}, {"legs": [leg("Buss", "4"), leg("Tunnelbana", "13")]}]

    class Resp:
        status_code = 200
        def json(self):
            return {"journeys": journeys}

    class Client:
        async def get(self, *a, **k):
            return Resp()

    monkeypatch.setattr(server, "_client", Client())
    got = asyncio.run(server.plan_trip("a", "b", None, None, "departure", "BUS")).trips
    assert [[l.line for l in t.legs if l.line] for t in got] == [["4"]]


def journey_at(dep, arr=None):
    """A one-leg metro journey leaving at `dep` and arriving at `arr` (datetimes)."""
    iso = lambda d: d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"legs": [{"origin": {"departureTimePlanned": iso(dep)}, "destination": {"arrivalTimePlanned": iso(arr or dep)},
                      "transportation": {"disassembledName": "10", "product": {"name": "Tunnelbana"}}}]}


class FakePlanner:
    """Answers each SL request from `batches`, keyed by the itd_time it was asked for; records the requests."""
    def __init__(self, batches):
        self.batches, self.sent = batches, []

    async def get(self, url, params=None, **k):
        self.sent.append(params)
        body = {"journeys": self.batches.get(params.get("itd_time"), [])}
        return type("Resp", (), {"status_code": 200, "json": lambda self: body})()


def test_arrive_by_puts_the_earlier_batch_first_and_keeps_the_latest_six(monkeypatch):
    stockholm = server.ZoneInfo("Europe/Stockholm")
    at = lambda hhmm: datetime(2026, 12, 8, *map(int, hhmm.split(":")), tzinfo=stockholm)
    arrive = lambda a: journey_at(at(a) - timedelta(minutes=5), at(a))
    # SL answers "arrive by 18:00" with trips arriving 17:50-18:00, then (asked by 17:49) 17:35-17:50
    fake = FakePlanner({"1800": [arrive(t) for t in ("17:50", "17:55", "18:00")],
                        "1749": [arrive(t) for t in ("17:35", "17:40", "17:45", "17:50")]})
    monkeypatch.setattr(server, "_client", fake)
    got = asyncio.run(server.plan_trip("a", "b", "2026-12-08", "18:00", "arrival", None)).trips
    assert [t.arrival_time for t in got] == ["17:35", "17:40", "17:45", "17:50", "17:55", "18:00"]
    assert fake.sent[0]["itd_trip_date_time_dep_arr"] == "arr" and fake.sent[1]["itd_time"] == "1749"


def test_leave_now_skips_trips_that_have_already_left(monkeypatch):
    now = datetime.now(timezone.utc)
    fake = FakePlanner({None: [journey_at(now - timedelta(minutes=2)), journey_at(now + timedelta(minutes=3))]})
    monkeypatch.setattr(server, "_client", fake)
    got = asyncio.run(server.plan_trip("a", "b", None, None, "departure", None)).trips
    assert len(got) == 1 and got[0].departure_time == server.format_time((now + timedelta(minutes=3)).isoformat())


def test_line_search_matches_the_exact_number(monkeypatch):
    lines = [
        {"id": 14, "line": "14", "transport_mode": "METRO", "group": "Tunnelbanans röda linje"},
        {"id": 924, "line": "14", "transport_mode": "BUS", "group": "Ersättningsbuss"},
        {"id": 140, "line": "140", "transport_mode": "BUS", "group": ""},
        {"id": 42, "line": "42X", "transport_mode": "TRAIN", "group": "Pendeltåg"},
        {"id": 999, "line": "99X", "transport_mode": "BUS", "group": "Ersättningsbuss"},
    ]
    async def fake():
        return lines
    monkeypatch.setattr(server, "get_cached_lines", fake)
    assert [l["id"] for l in asyncio.run(server.search_lines("14"))] == [14]
    assert [l["id"] for l in asyncio.run(server.search_lines("42x"))] == [42]
    assert [l["id"] for l in asyncio.run(server.search_lines("99x"))] == [999]  # only a replacement bus: still found


def test_trip_lines_come_from_static_gtfs():
    import io, zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("routes.txt", "\ufeffroute_id,route_short_name,route_type\nm14,14,401\nb14,14,714\nb4,4,700\ns14,14,1000\n")
        z.writestr("trips.txt", "route_id,service_id,trip_id,shape_id\nm14,1,t1,\nb14,1,t2,s2\nb4,1,t3,s3\nx,1,t4,s3\ns14,1,t5,\n")
        z.writestr("shapes.txt", "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                   "s2,59.0,18.0,1\ns2,59.00001,18.0,2\ns2,59.01,18.0,3\ns2,59.01001,18.0,4\n"  # 1 m steps are dropped, the end is kept
                   "s3,59.2,18.2,2\ns3,59.1,18.1,1\n")  # sorted by sequence
    static = server.parse_trip_lines(buf.getvalue())
    assert static["lines"] == {"t1": ("14", "METRO"), "t2": ("14", "BUS"), "t3": ("4", "BUS"), "t5": ("14", "SHIP")}  # a boat shares the metro's number
    assert static["shape"] == {"t2": "s2", "t3": "s3"}
    assert server.trip_shape(static, "t2") == [[59.0, 18.0], [59.01, 18.0], [59.01001, 18.0]]
    assert server.trip_shape(static, "t3") == [[59.1, 18.1], [59.2, 18.2]]
    assert server.trip_shape(static, "t1") is None


def test_line_vehicles_keeps_only_live_vehicles_of_the_line(monkeypatch):
    now = time.time()
    monkeypatch.setenv("TRAFIKLAB_RT_KEY", "x")
    async def lines():
        return [{"id": 924, "line": "14", "transport_mode": "BUS"}]
    monkeypatch.setattr(server, "get_cached_lines", lines)
    pos = lambda age: {"lat": 59.3, "lon": 18.0, "bearing": 0, "speed": 0, "timestamp": now - age}
    server._realtime_cache.update(timestamp=now, data={"stops": {}, "routes": {}, "positions": {"t1": pos(10), "t2": pos(10), "t5": pos(600)}})
    lines = {"t1": ("14", "METRO"), "t2": ("14", "BUS"), "t5": ("14", "BUS")}
    road = server.array("f", [59.3, 18.0, 59.31, 18.0])
    server._trip_lines_cache.update(timestamp=now, data={"lines": lines, "shape": {"t2": "s"}, "shapes": {"s": road}})
    server._gids_cache.update(timestamp=now, data={"place": {}})
    answer = asyncio.run(server.line_vehicles(924, have=[]))
    assert [v["id"] for v in answer["vehicles"]] == ["t2"]  # the replacement bus, not the metro, nor the stale one
    assert answer["vehicles"][0]["shape"] == "s" and len(answer["shapes"]["s"]) == 2  # its road
    again = asyncio.run(server.line_vehicles(924, have=["s"]))
    assert again["vehicles"][0]["shape"] == "s" and again["shapes"] == {}  # the client has it already
    server._trip_lines_cache.update(timestamp=None, data=None)
    assert asyncio.run(server.line_vehicles(924, have=[], cached_only=True))["vehicles"] == []  # never starts the download


def test_failed_static_download_is_not_retried_for_an_hour(monkeypatch):
    calls = []
    class Down:
        async def get(self, *a, **k):
            calls.append(1)
            raise httpx.ConnectTimeout("slow")
    monkeypatch.setattr(server, "_client", Down())
    monkeypatch.setattr(server, "_static_failed_at", 0.0)
    for _ in range(3):
        with pytest.raises(Exception):
            asyncio.run(server._load_trip_lines())
    assert len(calls) == 1


def test_line_info_survives_a_failed_disruptions_fetch(monkeypatch):
    async def lines():
        return [{"id": 3, "line": "3", "transport_mode": "BUS"}]
    class Busy:
        async def get(self, *a, **k):
            return httpx.Response(429)
    monkeypatch.setattr(server, "get_cached_lines", lines)
    monkeypatch.setattr(server, "_client", Busy())
    answer = asyncio.run(server.line_info(3))
    assert answer["deviations"] is None and answer["line"] == "3"


def test_backend_answers_with_and_without_the_vercel_prefix():
    from fastapi.testclient import TestClient

    client = TestClient(server.app)  # Vercel passes /_/backend on; local development does not
    assert client.get("/_/backend/api/stops/search", params={"q": "x"}).status_code == 422  # routed: q is too short
    assert client.get("/api/stops/search", params={"q": "x"}).status_code == 422
    assert client.get("/_/backend/nope").status_code == 404


def test_departures_take_only_numeric_stop_ids():
    from fastapi.testclient import TestClient

    assert TestClient(server.app).get("/api/departures/1%3Fx").status_code == 422  # "1?x" never reaches SL


def test_line_disruptions_are_cached_but_failures_are_not(monkeypatch):
    calls = []
    class SL:
        status = 429
        async def get(self, *a, **k):
            calls.append(1)
            return httpx.Response(SL.status, json=[{"message_variants": [{"language": "sv", "header": "H", "details": " d "}]}])
    monkeypatch.setattr(server, "_client", SL())
    server._dev_cache.clear()
    assert asyncio.run(server.line_deviations(7)) is None
    SL.status = 200
    assert asyncio.run(server.line_deviations(7)) == [{"header": "H", "details": "d"}]
    assert asyncio.run(server.line_deviations(7)) == [{"header": "H", "details": "d"}]
    assert len(calls) == 2  # the failure was asked again, the answer was not


def test_static_gtfs_never_comes_from_trafiklab(monkeypatch):
    asked = []
    class Copy:
        async def get(self, url, **k):
            asked.append((url, k.get("params")))
            return httpx.Response(500)
    monkeypatch.setenv("TRAFIKLAB_STATIC_KEY", "x")
    monkeypatch.setattr(server, "_client", Copy())
    monkeypatch.setattr(server, "_static_failed_at", 0.0)
    with pytest.raises(Exception):
        asyncio.run(server._load_trip_lines())
    assert asked == [(server.STATIC_URL, None)] and "samtrafiken" not in server.STATIC_URL  # the shared copy, no key spent


def test_line_vehicles_are_placed_once_per_realtime_refresh(monkeypatch):
    now = time.time()
    monkeypatch.setenv("TRAFIKLAB_RT_KEY", "x")
    async def lines():
        return [{"id": 925, "line": "15", "transport_mode": "BUS"}]
    monkeypatch.setattr(server, "get_cached_lines", lines)
    placed = []
    real = server._place_line_vehicles
    monkeypatch.setattr(server, "_place_line_vehicles", lambda *a: placed.append(1) or real(*a))
    feed = lambda: {"stops": {}, "routes": {}, "positions": {"t1": {"lat": 59.3, "lon": 18.0, "bearing": 0, "speed": 0, "timestamp": now}}}
    server._realtime_cache.update(timestamp=now, data=feed())
    server._trip_lines_cache.update(timestamp=now, data={"lines": {"t1": ("15", "BUS")}, "shape": {}, "shapes": {}})
    server._gids_cache.update(timestamp=now, data={"place": {}})
    for _ in range(3):  # three viewers
        assert [v["id"] for v in asyncio.run(server.line_vehicles(925, have=[]))["vehicles"]] == ["t1"]
    server._realtime_cache.update(timestamp=now, data=feed())  # the feed refreshed
    asyncio.run(server.line_vehicles(925, have=[]))
    assert len(placed) == 2


def test_stop_index_from_gtfs():
    import io, zipfile
    from datetime import date
    from tools import build_stop_index

    files = {
        "stops.txt": "stop_id,parent_station\nA1,A\nA2,A\nB1,\n",
        "routes.txt": "route_id,route_short_name\nr4,4\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                        "wk,1,1,1,1,1,0,0,20260101,20261231\n",
        "calendar_dates.txt": "service_id,date,exception_type\nwk,20261209,2\nsat,20261212,1\n",
        "trips.txt": "route_id,service_id,trip_id,trip_headsign\nr4,wk,t1,Radiohuset\nr4,sat,t2,Gullmarsplan\nr4,old,t3,X\n",
        "stop_times.txt": "trip_id,departure_time,stop_id,pickup_type,stop_headsign\n"
                          "t1,7:05:00,A1,,\nt1,07:10:00,B1,1,\nt2,25:10:00,A2,,Slussen\nt3,08:00:00,A1,,\n",
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    index = build_stop_index.build(zipfile.ZipFile(buf), date(2026, 12, 9), days=7)  # a Wednesday
    assert index["stops"] == {"A": [["07:05", "4", "Radiohuset", 0], ["25:10", "4", "Slussen", 1]]}  # B1: no pickup
    assert index["dates"] == [["20261210", "20261211", "20261214", "20261215"], ["20261212"]]  # 9th removed


def test_leg_carries_notices_cancellation_and_planned_times():
    lift = {"type": "stopInfo", "priority": "veryLow", "infoLinks": [{"title": "Gamla stan: Hissen är avstängd."}]}
    late = {"type": "tripMessage", "priority": "normal", "infoLinks": [{"title": "Försenad avgång"}]}
    leg = server.parse_leg({
        "origin": {"name": "Gamla stan", "departureTimePlanned": "2026-12-09T19:30:00Z", "departureTimeEstimated": "2026-12-09T19:33:10Z"},
        "destination": {"name": "Slussen", "arrivalTimePlanned": "2026-12-09T19:35:00Z", "arrivalTimeEstimated": "2026-12-09T19:35:40Z"},
        "transportation": {"disassembledName": "17", "product": {"name": "Tunnelbana"}},
        "infos": [lift, {**lift, "id": "again"}, late],
        "realtimeStatus": ["MONITORED", "TRIP_CANCELLED"],
    })
    assert leg.deviations == ["Försenad avgång", "Gamla stan: Hissen är avstängd."]  # important first, repeats once
    assert leg.cancelled
    assert (leg.departure_time, leg.planned_departure) == ("20:33", "20:30")
    assert leg.planned_arrival is None  # 40 s late is on time
    plain = server.parse_leg({"origin": {"name": "a"}, "destination": {"name": "b"}})
    assert plain.deviations is None and not plain.cancelled and plain.planned_departure is None


def test_bus_line_path_picks_longest_shape_through_the_stops():
    from array import array
    short = array("f", [59.0, 18.0, 59.01, 18.0])
    long = array("f", [58.99, 18.0, 59.0, 18.0, 59.01, 18.0, 59.02, 18.0])
    other = array("f", [59.0, 19.0, 59.01, 19.0])
    static = {"lines": {"a": ("4", "BUS"), "b": ("4", "BUS"), "c": ("4", "BUS")}, "shape": {"a": "s", "b": "l", "c": "o"},
              "shapes": {"s": short, "l": long, "o": other}}
    got = server.bus_line_path(static, "4", [[59.0, 18.0], [59.01, 18.0]])
    assert len(got) == 4 and got[0][0] == 58.99
    assert server.bus_line_path(static, "5", [[59.0, 18.0], [59.01, 18.0]]) is None
    assert server.bus_line_path(None, "4", [[59.0, 18.0], [59.01, 18.0]]) is None


def test_line_disruptions_use_the_asked_language_with_swedish_as_fallback(monkeypatch):
    class SL:
        async def get(self, *a, **k):
            both = {"message_variants": [{"language": "sv", "header": "Svenska", "details": ""}, {"language": "en", "header": "English", "details": ""}]}
            only_sv = {"message_variants": [{"language": "sv", "header": "Bara svenska", "details": ""}]}
            return httpx.Response(200, json=[both, only_sv])
    monkeypatch.setattr(server, "_client", SL())
    server._dev_cache.clear()
    heads = lambda lang: [d["header"] for d in asyncio.run(server.line_deviations(9, lang))]
    assert heads("en") == ["English", "Bara svenska"]
    assert heads("sv") == ["Svenska", "Bara svenska"]


def test_search_adds_addresses_and_places_after_stops_only_when_asked(monkeypatch):
    asked = []

    async def no_sites():
        return []

    class FakeResponse:
        status_code = 200
        def json(self):
            return {"locations": [
                {"type": "poi", "id": "poiID:1:Skansen", "name": "Skansen", "parent": {"name": "Stockholm"}, "coord": [59.3, 18.1], "matchQuality": 1000},
                {"type": "stop", "id": "9091001000001405", "name": "Stockholm, Skansen", "disassembledName": "Skansen",
                 "properties": {"stopId": "18001405"}, "coord": [59.3, 18.1], "matchQuality": 900},
                {"type": "singlehouse", "id": "streetID:2:1:Gatan", "name": "Solna, Skansgatan 1", "disassembledName": "Skansgatan 1",
                 "parent": {"name": "Solna"}, "coord": [59.4, 18.0], "matchQuality": 950}]}

    class FakeClient:
        async def get(self, url, params=None, **k):
            asked.append(params["any_obj_filter_sf"])
            return FakeResponse()

    monkeypatch.setattr(server, "get_cached_sites", no_sites)
    monkeypatch.setattr(server, "_client", FakeClient())
    monkeypatch.setattr(server, "_search_cache", {})
    found = asyncio.run(server.search_stops("skans", places=True))
    assert [(r.type, r.name, r.locality) for r in found] == [
        ("STOP", "Skansen", None), ("POI", "Skansen", "Stockholm"), ("ADDRESS", "Skansgatan 1", "Solna")]
    assert found[1].id == found[1].global_id == "poiID:1:Skansen"
    assert server.global_stop_id(found[2].global_id) == "streetID:2:1:Gatan"  # the planner gets it unchanged
    assert [r.id for r in asyncio.run(server.search_stops("skans", places=False))] == ["1405"]
    assert asked == [46, 2]
