const DUE = ["Nu", "1 min", "2 min", "3 min"];

export const isCancelled = (dep) =>
  dep.state === "CANCELLED" || (dep.deviations || []).some((m) => /^inställd/i.test(m));

// Watched departures that are about to leave and have not been announced. Adds them to `seen`.
export const dueAlerts = (alerts, stopId, departures, seen) =>
  departures.filter((dep) => {
    if (isCancelled(dep) || !DUE.includes(dep.display_time)) return false;
    const key = `${stopId}-${dep.line}-${dep.destination}`;
    if (!alerts.some((a) => a.key === key)) return false;
    const id = `${key}-${dep.scheduled}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });

// The stop to open first: the nearest one, unless a metro or rail station is not much further away.
// `stops` is sorted by distance and carries `rail` and `distance` (metres), as /nearby returns it.
export const closestStation = (stops, extra = 400) =>
  stops.find((s) => s.rail && s.distance <= stops[0].distance + extra) || stops[0];
