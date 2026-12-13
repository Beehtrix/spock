"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { describe, test } = require("node:test");
const { expectConforms } = require("../dist/cjs/index.js");

const SPEC = path.resolve(__dirname, "../examples/stock_ledger/spec/stock_ledger.spock");

describe("spock-trace (CJS)", () => {
  test("require('spock-trace') works in CommonJS", async () => {
    const report = await expectConforms(SPEC, "conserved", (rec) => {
      rec.init({ free: 2, held: 0 });
      rec.step("reserve", { free: 1, held: 1 });
      rec.step("cancel", { free: 2, held: 0 });
    });
    assert.equal(report.outcome.kind, "matches");
  });
});
