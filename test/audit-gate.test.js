import assert from "node:assert/strict";
import test from "node:test";
import { blockingAdvisories } from "../scripts/audit-gate.mjs";

const report = (id, severity = "high") => ({
  metadata: {},
  vulnerabilities: { pkg: { via: ["other", { name: "pkg", severity, url: `https://github.com/advisories/${id}` }] } },
});
const exceptions = [{ id: "GHSA-known", expires: "2027-01-31" }];

test("audit gate allows only listed, unexpired high advisories", () => {
  assert.deepEqual(blockingAdvisories(report("GHSA-known"), "2027-01-31", exceptions), []);
  assert.equal(blockingAdvisories(report("GHSA-known"), "2027-02-01", exceptions).length, 1);
  assert.equal(blockingAdvisories(report("GHSA-new", "critical"), "2027-01-01", exceptions).length, 1);
  assert.deepEqual(blockingAdvisories(report("GHSA-new", "moderate"), "2027-01-01", exceptions), []);
});

test("audit gate fails closed without a report", () => {
  assert.throws(() => blockingAdvisories({ error: {} }, "2027-01-01"), /no vulnerability report/);
});
