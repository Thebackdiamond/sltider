import { closestStation, dueAlerts, isCancelled } from "./departures";

const dep = { line: "13", destination: "Norsborg", scheduled: "2026-01-01T10:00:00", display_time: "3 min" };
const alerts = [{ key: "9001-13-Norsborg" }];

test("a watched departure is announced once as it counts down", () => {
  const seen = new Set();
  expect(dueAlerts(alerts, "9001", [dep], seen)).toHaveLength(1);
  expect(dueAlerts(alerts, "9001", [{ ...dep, display_time: "2 min" }], seen)).toHaveLength(0);
});

test("unwatched, distant and cancelled departures are not announced", () => {
  expect(dueAlerts(alerts, "9002", [dep], new Set())).toHaveLength(0);
  expect(dueAlerts(alerts, "9001", [{ ...dep, display_time: "9 min" }], new Set())).toHaveLength(0);
  expect(dueAlerts(alerts, "9001", [{ ...dep, state: "CANCELLED" }], new Set())).toHaveLength(0);
  expect(isCancelled({ deviations: ["Inställd"] })).toBe(true);
});

test("a metro station a little further away beats the nearest bus stop", () => {
  const stops = [{ id: "1", distance: 80 }, { id: "2", distance: 300, rail: true }, { id: "3", distance: 700, rail: true }];
  expect(closestStation(stops).id).toBe("2");
  expect(closestStation([stops[0], stops[2]]).id).toBe("1"); // too far: stay with the nearest
  expect(closestStation([])).toBeUndefined();
});
