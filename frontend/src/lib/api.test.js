import { query } from "./api";

test("query repeats array keys and skips empty values", () => {
  expect(query({ a: 1, b: [2, 3], c: null, d: undefined, e: "å b" })).toBe("a=1&b=2&b=3&e=%C3%A5+b");
});
