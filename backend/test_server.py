import asyncio
from datetime import datetime, timedelta, timezone

import server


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


def test_stale_cache_used_when_sl_is_down():
    server._sites_cache.update(data=[{"id": 1}], timestamp=0)  # expired

    class Down:
        async def get(self, *a, **k):
            raise server.httpx.ConnectTimeout("down")

    server._client = Down()
    assert asyncio.run(server.get_cached_sites()) == [{"id": 1}]


def test_hubs_outrank_small_stops():
    assert server.size_boost({"stop_areas": [1] * 5}) > server.size_boost({"stop_areas": [1]})
    assert server.size_boost({}) == 0
    assert server.size_boost({"stop_areas": [1] * 11}) == server.size_boost({"stop_areas": [1] * 10})  # capped


def test_trip_leg_carries_route_shape():
    leg = {
        "origin": {"coord": [59.0, 18.0]}, "destination": {"coord": [59.1, 18.1]},
        "transportation": {"product": {"name": "Tunnelbana"}},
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

    server._client = Client()
    got = asyncio.run(server.plan_trip("a", "b", None, None, "departure", None)).trips[0].legs[0]
    assert len(got.path) == 3 and [s.name for s in got.stops] == ["A", "B"]


def test_match_trip():
    stops = {"S": [(1000, "a"), (1010, "a"), (1100, "b"), (3000, "c")]}
    assert server.match_trip(stops, "S", 1005) == "a"
    assert server.match_trip(stops, "S", 1090) == "b"
    assert server.match_trip(stops, "S", 2000) is None  # nothing near
    assert server.match_trip(stops, "X", 1000) is None  # unknown stop
    assert server.match_trip({"S": [(1000, "a"), (1010, "b")]}, "S", 1005) is None  # too close to call
