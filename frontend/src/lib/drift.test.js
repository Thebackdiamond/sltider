import { drift } from "./drift";

const v = { lat: 59.3, lon: 18.0, speed: 10, timestamp: 1000 };
const north = (p) => (p[0] - v.lat) * 111320; // metres

test("a vehicle moves on at its speed, for at most 30 seconds", () => {
  expect(north(drift(v, 1010, null, 0))).toBeCloseTo(100, 0);
  expect(north(drift(v, 2000, null, 0))).toBeCloseTo(300, 0);
  expect(drift({ ...v, speed: 0 }, 1010, null, 0)).toEqual([v.lat, v.lon]);
  expect(drift(v, 990, null, 0)).toEqual([v.lat, v.lon]); // a report from the future: stay put
});

test("on rail it follows the track ahead, and stops at its end", () => {
  const east = 1 / (111320 * Math.cos((59.3 * Math.PI) / 180)); // one metre of longitude
  const track = [[59.3, 18.0], [59.3 + 50 / 111320, 18.0], [59.3 + 50 / 111320, 18.0 + 500 * east]]; // 50 m north, then east
  const p = drift(v, 1010, track, 0); // 100 m: round the corner
  expect(north(p)).toBeCloseTo(50, 0);
  expect((p[1] - v.lon) / east).toBeCloseTo(50, 0);
  expect(drift({ ...v, speed: 100 }, 1030, track, 0)).toEqual(track[2]);
  // a track that starts far from the vehicle is not used
  expect(north(drift(v, 1010, [[59.31, 18.0], [59.32, 18.0]], 0))).toBeCloseTo(100, 0);
});
