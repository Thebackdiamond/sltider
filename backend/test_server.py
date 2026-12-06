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
