const DUE = ["Nu", "1 min", "2 min", "3 min"];

export const isCancelled = (dep) =>
  dep.state === "CANCELLED" || (dep.deviations || []).some((m) => /^inställd/i.test(m));

// A watch is one departure: the stop, the line and its scheduled time
export const alertKey = (stopId, dep) => `${stopId}-${dep.line}-${dep.destination}-${dep.scheduled}`;

// Watched departures that are about to leave and have not been announced. Adds them to `seen`.
export const dueAlerts = (alerts, stopId, departures, seen) =>
  departures.filter((dep) => {
    if (isCancelled(dep) || !DUE.includes(dep.display_time)) return false;
    const key = alertKey(stopId, dep);
    if (!alerts.some((a) => a.key === key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

// Watches still worth keeping: an hour after its scheduled time a departure is long gone (or never came)
export const liveAlerts = (alerts, now) => alerts.filter((a) => a.scheduled && Date.parse(a.scheduled) > now - 3600e3);

// "YYYY-MM-DD" of the device's local day
export const dayKey = (now) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");

// Saved journeys whose daily reminder ("HH:MM" in `clock`) is due: weekdays, in the 10 minutes after it
// (timers in a background tab can be late), once a day. `fired` maps a route key to the day it last fired.
export const dueClocks = (routes, now, fired) => {
  if (now.getDay() === 0 || now.getDay() === 6) return [];
  const mins = now.getHours() * 60 + now.getMinutes();
  return routes.filter((r) => {
    if (!r.clock || fired[r.key] === dayKey(now)) return false;
    const [h, m] = r.clock.split(":").map(Number);
    const late = mins - (h * 60 + m);
    return late >= 0 && late < 10;
  });
};

// The stop to open first: the nearest one, unless a metro or rail station is not much further away.
// `stops` is sorted by distance and carries `rail` and `distance` (metres), as /nearby returns it.
export const closestStation = (stops, extra = 400) =>
  stops.find((s) => s.rail && s.distance <= stops[0].distance + extra) || stops[0];
