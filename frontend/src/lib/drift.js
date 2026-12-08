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

// Where a vehicle reported as `v` ({ lat, lon, speed in m/s, timestamp in s }) likely is at `now` (s): along `path`
// (the rail track ahead of it) when that starts at the vehicle, else straight on along `bearing` (degrees).
export const drift = (v, now, path, bearing) => {
  const d = (v.speed || 0) * Math.min(Math.max(now - (v.timestamp || now), 0), CAP);
  if (d < 1) return [v.lat, v.lon];
  if (path?.length > 1 && metres([v.lat, v.lon], path[0]) < NEAR) return along(path, d);
  const r = (bearing * Math.PI) / 180;
  return [v.lat + (d * Math.cos(r)) / M, v.lon + (d * Math.sin(r)) / (M * Math.cos((v.lat * Math.PI) / 180))];
};
