import { stopParam, stopFromParam } from "./url";

const roundTrip = (s) => stopFromParam(new URLSearchParams(`x=${stopParam(s)}`).get("x"));

test("a stop survives the address bar", () => {
  expect(roundTrip({ id: "9001", global_id: "9091001000009001", name: "T-Centralen" }))
    .toEqual({ id: "9001", global_id: "9091001000009001", name: "T-Centralen" });
  expect(roundTrip({ id: "1", name: "Sankt Eriksplan & Odenplan | norr" }))
    .toEqual({ id: "1", name: "Sankt Eriksplan & Odenplan | norr" });
});

test("missing or broken values give no stop", () => {
  expect(stopFromParam(null)).toBeNull();
  expect(stopFromParam("")).toBeNull();
  expect(stopFromParam("9001")).toBeNull();
});
