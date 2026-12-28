// Every contract of the set answers `version()` at its own address, and all answer the same
// (TODO next iteration, item 15: a caller with an address alone can tell which rules it follows).
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const H = require("./helpers");

describe("version()", () => {
  it("the aggregator, the keeper (through its lens) and the beacons answer Version.sol's value", async () => {
    const core = await H.deployCore();
    const src = fs.readFileSync(path.join(__dirname, "..", "contracts", "Version.sol"), "utf8");
    const want = /VERDIKTA_VERSION = "(\d+\.\d+\.\d+)";/.exec(src)[1];
    expect(await core.agg.version()).to.equal(want);
    expect(await core.keeper.version()).to.equal(want);
    expect(await core.beacons.version()).to.equal(want);
  });
});
