import { closestStation, dayKey, dueAlerts, dueClocks, isCancelled, liveAlerts, nextInstead, soon } from "./departures";

const dep = { line: "13", destination: "Norsborg", scheduled: "2026-01-01T10:00:00", display_time: "3 min" };
const alerts = [{ key: "9001-13-Norsborg-2026-01-01T10:00:00" }];

test("a watched departure is announced once as it counts down", () => {
  const seen = new Set();
  expect(dueAlerts(alerts, "9001", [dep], seen)).toHaveLength(1);
  expect(dueAlerts(alerts, "9001", [{ ...dep, display_time: "2 min" }], seen)).toHaveLength(0);
});

test("unwatched, distant and cancelled departures are not announced", () => {
  expect(dueAlerts(alerts, "9002", [dep], new Set())).toHaveLength(0);
  expect(dueAlerts(alerts, "9001", [{ ...dep, display_time: "9 min" }], new Set())).toHaveLength(0);
  expect(dueAlerts(alerts, "9001", [{ ...dep, state: "CANCELLED" }], new Set())).toHaveLength(0);
  expect(dueAlerts(alerts, "9001", [{ ...dep, scheduled: "2026-01-01T10:07:00" }], new Set())).toHaveLength(0); // the next bus on the line
  expect(isCancelled({ deviations: ["Inställd"] })).toBe(true);
});

test("a watch is dropped an hour after its departure, and old watches without a time at once", () => {
  const now = Date.parse("2026-01-01T10:30:00");
  const kept = [{ scheduled: "2026-01-01T10:00:00" }];
  expect(liveAlerts([...kept, { scheduled: "2026-01-01T09:00:00" }, { key: "9001-13-Norsborg" }], now)).toEqual(kept);
});

test("a metro station a little further away beats the nearest bus stop", () => {
  const stops = [{ id: "1", distance: 80 }, { id: "2", distance: 300, rail: true }, { id: "3", distance: 700, rail: true }];
  expect(closestStation(stops).id).toBe("2");
  expect(closestStation([stops[0], stops[2]]).id).toBe("1"); // too far: stay with the nearest
  expect(closestStation([])).toBeUndefined();
});

test("a daily reminder fires on weekdays, once, in the 10 minutes after its time", () => {
  const routes = [{ key: "a", clock: "07:30" }, { key: "b" }];
  const mon = (h, m) => new Date(2026, 11, 7, h, m); // 7 Dec 2026 is a Monday
  expect(dueClocks(routes, mon(7, 29), {})).toEqual([]);
  expect(dueClocks(routes, mon(7, 30), {}).map((r) => r.key)).toEqual(["a"]);
  expect(dueClocks(routes, mon(7, 39), {}).map((r) => r.key)).toEqual(["a"]);
  expect(dueClocks(routes, mon(7, 40), {})).toEqual([]);
  expect(dueClocks(routes, mon(7, 31), { a: dayKey(mon(7, 31)) })).toEqual([]); // already fired today
  expect(dueClocks(routes, mon(7, 31), { a: "2026-12-04" }).length).toBe(1); // fired last Friday
  expect(dueClocks(routes, new Date(2026, 11, 6, 7, 30), {})).toEqual([]); // Sunday
  expect(dayKey(mon(7, 30))).toBe("2026-12-07");
});

test("after a cancelled departure: the next one the same way, and the full run if that one stops short", () => {
  const run = (hhmm, destination, extra) => ({ line: "19", transport_mode: "METRO", direction_code: 2, destination, scheduled: `2026-01-01T${hhmm}:00`, ...extra });
  const gone = run("01:02", "Hagsätra", { state: "CANCELLED" });
  const board = [
    run("00:55", "Hagsätra"), // leaves before the cancelled one
    gone,
    run("01:05", "Hässelby strand", { direction_code: 1 }),
    run("01:08", "Hagsätra", { state: "CANCELLED" }),
    run("01:12", "Högdalen"),
    run("01:27", "Hagsätra"),
  ];
  expect(nextInstead(gone, board)).toEqual({ next: board[4], short: true, full: board[5] });
  expect(nextInstead(gone, [gone, board[5]])).toEqual({ next: board[5], short: false, full: undefined });
  expect(nextInstead(gone, board.slice(0, 4))).toEqual({ next: undefined, short: false, full: undefined });
  // the cancelled one was itself the short run: a longer one passes its destination
  const shortRun = run("01:02", "Högdalen", { state: "CANCELLED", ahead: 8 });
  const longer = run("01:12", "Hagsätra", { ahead: 11 });
  expect(nextInstead(shortRun, [longer])).toEqual({ next: longer, short: false, full: undefined });
  expect(nextInstead({ ...shortRun, ahead: null }, [longer]).short).toBe(true); // distance unknown
});

test("a departure's time reads as a phrase in each of SL's forms", () => {
  // the tests run in English (navigator.language)
  expect(soon({ display_time: "8 min" })).toBe("in 8 min");
  expect(soon({ display_time: "19:16" })).toBe("at 19:16");
  expect(soon({ display_time: "Nu" })).toBe("now");
});
