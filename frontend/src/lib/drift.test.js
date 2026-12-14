import { course, drift } from "./drift";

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

test("without a speed it reaches the next stop at its expected time, and waits there", () => {
  const track = [[59.3, 18.0], [59.3 + 100 / 111320, 18.0], [59.3 + 300 / 111320, 18.0]];
  const route = [
    { lat: 59.29, lon: 18.0, passed: true, time: 900 },
    { lat: 59.3 + 100 / 111320, lon: 18.0, passed: false, time: 1020 }, // 100 m ahead, 20 s after the report
    { lat: 59.3 + 300 / 111320, lon: 18.0, passed: false, time: 1100 },
  ];
  const m = { ...v, speed: -0.3, route };
  expect(north(drift(m, 1010, track, 0))).toBeCloseTo(50, 0);
  expect(north(drift(m, 1060, track, 0))).toBeCloseTo(100, 0);
  expect(drift({ ...m, route: [] }, 1010, track, 0)).toEqual([v.lat, v.lon]); // no stop ahead: stay put
  expect(drift(m, 1010, null, 0)).toEqual([v.lat, v.lon]); // no track: stay put
});

test("a road that loops back past the stop does not count the far pass", () => {
  const m = 1 / 111320, e = 1 / (111320 * Math.cos((59.3 * Math.PI) / 180));
  // 100 m north, 2 km east and back, ending 2 m from the stop; the way out passes it 20 m off
  const road = [[59.3, 18.0], [59.3 + 100 * m, 18.0], [59.3 + 100 * m, 18.0 + 2000 * e], [59.3 + 120 * m, 18.0 + 2000 * e], [59.3 + 120 * m, 18.0 + 2 * e]];
  const route = [{ lat: 59.3 + 120 * m, lon: 18.0, passed: false, time: 1020 }];
  expect(north(drift({ ...v, speed: -0.3, route }, 1020, road, 0))).toBeCloseTo(100, 0);
});

test("the arrow follows the line where the vehicle is, not the way to it", () => {
  const m = 1 / 111320, e = 1 / (111320 * Math.cos((59.3 * Math.PI) / 180));
  // 100 m north, then 100 m east, then back south
  const road = [[59.3, 18.0], [59.3 + 100 * m, 18.0], [59.3 + 100 * m, 18.0 + 100 * e], [59.3, 18.0 + 100 * e]];
  expect(course(road, [59.3 + 10 * m, 18.0 + 5 * e])).toBeCloseTo(0, 0);
  expect(course(road, [59.3 + 100 * m, 18.0 + 30 * e])).toBeCloseTo(90, 0);
  expect(course(road, [59.3, 18.0 + 100 * e])).toBeCloseTo(180, 0); // the very end
  expect(course(road, [59.31, 18.0])).toBeNull(); // off the line
  expect(course(null, [59.3, 18.0])).toBeNull();
});
