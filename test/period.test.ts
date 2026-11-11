import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_WINDOWS, monthWindows } from "../src/period.js";

test("one month stays one window", () => {
  assert.deepEqual(monthWindows("2026-09-01T00:00:00", "2026-09-30T23:59:59"), [
    { dateFrom: "2026-09-01T00:00:00", dateTo: "2026-09-30T23:59:59" },
  ]);
});

test("dates without time cover whole days", () => {
  assert.deepEqual(monthWindows("2026-11-01", "2026-11-12"), [{ dateFrom: "2026-11-01T00:00:00", dateTo: "2026-11-12T23:59:59" }]);
});

test("a range across months is split on month boundaries, including a leap February and a year change", () => {
  assert.deepEqual(monthWindows("2027-12-20", "2028-03-02T10:00"), [
    { dateFrom: "2027-12-20T00:00:00", dateTo: "2027-12-31T23:59:59" },
    { dateFrom: "2028-01-01T00:00:00", dateTo: "2028-01-31T23:59:59" },
    { dateFrom: "2028-02-01T00:00:00", dateTo: "2028-02-29T23:59:59" },
    { dateFrom: "2028-03-01T00:00:00", dateTo: "2028-03-02T10:00:00" },
  ]);
});

test("a zone suffix is kept as given", () => {
  assert.deepEqual(monthWindows("2026-10-31T22:00:00Z", "2026-11-01T01:00:00Z"), [
    { dateFrom: "2026-10-31T22:00:00Z", dateTo: "2026-10-31T23:59:59Z" },
    { dateFrom: "2026-11-01T00:00:00Z", dateTo: "2026-11-01T01:00:00Z" },
  ]);
});

test("invalid input is refused", () => {
  assert.throws(() => monthWindows("2026-11-12", "2026-11-01"), /after dateTo/);
  assert.throws(() => monthWindows("2026-02-30", "2026-03-01"), /not a valid date/);
  assert.throws(() => monthWindows("12.11.2026", "2026-11-30"), /ISO date/);
  assert.throws(() => monthWindows("2026-11-01Z", "2026-11-30"), /time-zone/);
  assert.equal(monthWindows("2025-01-01", "2026-12-31").length, MAX_WINDOWS);
  assert.throws(() => monthWindows("2025-01-01", "2027-01-01"), /longer than 24 months/);
});
