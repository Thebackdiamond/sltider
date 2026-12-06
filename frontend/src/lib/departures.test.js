import { dueAlerts, isCancelled } from "./departures";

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
