import { smooth } from "./smooth";

test("the curve passes through every point, with the ends unchanged", () => {
  const pts = [[59.3, 18.0], [59.301, 18.001], [59.31, 18.02], [59.31, 18.02], [59.32, 18.0]];
  const out = smooth(pts);
  [pts[0], pts[1], pts[2], pts[4]].forEach((p) => expect(out.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-9)).toBe(true));
  expect(out[0]).toEqual(pts[0]);
  expect(out[out.length - 1]).toEqual(pts[4]);
});

test("uneven gaps do not overshoot the points' bounding box much", () => {
  const out = smooth([[0, 0], [0.001, 0], [1, 0.5], [1.001, 1]]);
  expect(out.every((p) => p[0] > -0.1 && p[0] < 1.1 && p[1] > -0.1 && p[1] < 1.1)).toBe(true);
});

test("fewer than three points are returned as they are", () => {
  expect(smooth([[1, 2], [3, 4]])).toEqual([[1, 2], [3, 4]]);
});
