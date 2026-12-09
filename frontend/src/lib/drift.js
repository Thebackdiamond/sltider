// Moving a live vehicle on between position reports, from its reported speed.
const M = 111320; // metres per degree of latitude
const CAP = 30; // seconds: past this the guess goes wrong (a bus turns, a train stops at a station)
const NEAR = 100; // metres: a track that starts further from the vehicle is not where it is

const metres = (a, b) => Math.hypot(b[0] - a[0], (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180)) * M;

// The point `d` metres along `path` ([[lat, lon], ...]); its end when the path is shorter
const along = (path, d) => {
  for (let i = 0; i < path.length - 1; i++) {
    const [a, b] = [path[i], path[i + 1]];
    const len = metres(a, b);
    if (d <= len) {
      const t = len ? d / len : 0;
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
    d -= len;
  }
  return path[path.length - 1];
};

// The next stop the vehicle has yet to reach (`route` rows with `time`), as metres along `path` (to the path point
// nearest it) and seconds from the report
const toNext = (v, path) => {
  const next = (v.route || []).find((p) => !p.passed && p.time > v.timestamp);
  if (!next) return null;
  // only as far along as the stop can be: a road that loops back can pass closer to it on the way back
  const reach = 3 * metres(path[0], [next.lat, next.lon]) + 300;
  let best = Infinity, at = 0, run = 0;
  for (let i = 0; i < path.length && run <= reach; i++) {
    const gap = metres(path[i], [next.lat, next.lon]);
    if (gap < best) [best, at] = [gap, run];
    if (i < path.length - 1) run += metres(path[i], path[i + 1]);
  }
  return { d: at, secs: next.time - v.timestamp };
};

// Where a vehicle reported as `v` ({ lat, lon, speed in m/s, timestamp in s, route }) likely is at `now` (s): along `path`
// (the track or road ahead of it) when that starts at the vehicle, else straight on along `bearing` (degrees).
// Without a speed (the metro reports -0.3) it moves along the path so as to reach the next stop at its expected time.
export const drift = (v, now, path, bearing) => {
  const dt = Math.max(now - (v.timestamp || now), 0);
  const onPath = path?.length > 1 && metres([v.lat, v.lon], path[0]) < NEAR;
  if (!(v.speed >= 0)) {
    const next = onPath && toNext(v, path);
    return next ? along(path, next.d * Math.min(dt / next.secs, 1)) : [v.lat, v.lon];
  }
  const d = v.speed * Math.min(dt, CAP);
  if (d < 1) return [v.lat, v.lon];
  if (onPath) return along(path, d);
  const r = (bearing * Math.PI) / 180;
  return [v.lat + (d * Math.cos(r)) / M, v.lon + (d * Math.sin(r)) / (M * Math.cos((v.lat * Math.PI) / 180))];
};
