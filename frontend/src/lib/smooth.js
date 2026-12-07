// Centripetal Catmull-Rom spline (Barry-Goldman form): a smooth curve through every point that does not
// overshoot or loop when the points are unevenly spaced.
export const smooth = (input, steps = 8) => {
  const pts = input.filter((p, i) => i === 0 || p[0] !== input[i - 1][0] || p[1] !== input[i - 1][1]); // zero-length gaps divide by 0
  if (pts.length < 3) return pts;
  const mix = (a, b, wa, wb) => [a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb];
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i], p2 = pts[i + 1];
    const p0 = i > 0 ? pts[i - 1] : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
    const p3 = i + 2 < pts.length ? pts[i + 2] : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];
    const t1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) ** 0.5;
    const t2 = t1 + Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) ** 0.5;
    const t3 = t2 + Math.hypot(p3[0] - p2[0], p3[1] - p2[1]) ** 0.5;
    for (let k = 0; k < steps; k++) {
      const t = t1 + ((t2 - t1) * k) / steps;
      const a1 = mix(p0, p1, (t1 - t) / t1, t / t1);
      const a2 = mix(p1, p2, (t2 - t) / (t2 - t1), (t - t1) / (t2 - t1));
      const a3 = mix(p2, p3, (t3 - t) / (t3 - t2), (t - t2) / (t3 - t2));
      const b1 = mix(a1, a2, (t2 - t) / t2, t / t2);
      const b2 = mix(a2, a3, (t3 - t) / (t3 - t1), (t - t1) / (t3 - t1));
      out.push(mix(b1, b2, (t2 - t) / (t2 - t1), (t - t1) / (t2 - t1)));
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
};
