// scripts/deployment-record.js (TODO item 12): a deployment's record is made from the chain and the
// build, read back against the chain, and the ABI is recovered from an address alone.
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const hre = require("hardhat");
const H = require("./helpers");
const R = require("../scripts/deployment-record");

const PROJECT = path.join(__dirname, "..");
const reader = { getCode: (address) => hre.network.provider.request({ method: "eth_getCode", params: [address, "latest"] }) };

/** A stand-in for an IPFS node and gateway: add stores a file under its CID, /ipfs/<cid> serves it. */
async function fakeIpfs({ lie = false } = {}) {
  const files = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      if (req.method === "POST" && url.pathname === "/api/v0/add") {
        const body = Buffer.concat(chunks);
        const start = body.indexOf("\r\n\r\n") + 4;
        const end = body.lastIndexOf(Buffer.from("\r\n--"));
        const bytes = body.subarray(start, end);
        const cid = R.cidV0(bytes);
        files.set(cid, bytes);
        res.end(JSON.stringify({ Name: "f", Hash: lie ? "QmNotTheHashOfTheseBytes" : cid }) + "\n");
      } else if (req.method === "GET" && url.pathname.startsWith("/ipfs/") && files.has(url.pathname.slice(6))) {
        res.end(files.get(url.pathname.slice(6)));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, files, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe("deployment-record", () => {
  let core, contracts, chainId;
  before(async () => {
    core = await H.deployCore();
    chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
    contracts = [
      { name: "ReputationAggregator", address: await core.agg.getAddress() },
      { name: "ReputationKeeper", address: await core.keeper.getAddress() },
      { name: "ReputationKeeperLens", address: await core.keeper.lens() },
      { name: "JuryBeacons", address: await core.beacons.getAddress() },
    ];
  });

  it("the CID of a known file is the one ipfs add gives", () => {
    // `echo "hello world" | ipfs add` (CIDv0, the default chunker)
    expect(R.cidV0(Buffer.from("hello world\n"))).to.equal("QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o");
  });

  it("records each contract from its code and the build, writes its metadata, and the record holds against the chain", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "deployment-record-"));
    const { record, problems } = await R.makeRecord({ reader, chainId, contracts, project: PROJECT, out });
    expect(problems).to.deep.equal([]);
    expect(Object.keys(record.contracts)).to.deep.equal(contracts.map((c) => c.name));
    for (const c of contracts) {
      const row = record.contracts[c.name];
      expect(row.address).to.equal(c.address);
      const metadata = fs.readFileSync(path.join(out, `${c.name}.metadata.json`));
      expect(R.cidV0(metadata)).to.equal(row.metadataCid);
      expect(JSON.parse(metadata).output.abi.length).to.equal(row.abiEntries).and.to.be.greaterThan(0);
    }
    // the aggregator's metadata holds the ABI the tests call it by
    const abi = JSON.parse(fs.readFileSync(path.join(out, "ReputationAggregator.metadata.json"))).output.abi;
    expect(abi.some((f) => f.name === "drawJury")).to.equal(true);
    const saved = JSON.parse(fs.readFileSync(path.join(out, "record.json"), "utf8"));
    expect(await R.checkRecord({ reader, chainId, record: saved })).to.deep.equal([]);
    // a record of another chain, an address with other code, and an address with none are each named
    expect(await R.checkRecord({ reader, chainId: chainId + 1, record: saved })).to.have.length(1);
    const swapped = JSON.parse(JSON.stringify(saved));
    swapped.contracts.JuryBeacons.address = contracts[0].address;
    swapped.contracts.ReputationKeeper.address = "0x00000000000000000000000000000000000000aa";
    const found = await R.checkRecord({ reader, chainId, record: swapped });
    expect(found.join("\n")).to.match(/JuryBeacons: the code at .* is not the code recorded/).and.to.match(/JuryBeacons: .* names other metadata/).and.to.match(/ReputationKeeper: no code at/);
  });

  it("the deploy scripts give the keeper's record its metadata, and it is the one its code names", async () => {
    // The plugin adds the build's metadata to a deployment by name only when it writes to disk, so on
    // this in-memory chain the others have none. The keeper is deployed from an artifact object (for
    // its merged ABI), which carries whatever the script gave it: the metadata must be in it.
    await hre.deployments.fixture(["config"]);
    try {
      const d = await hre.deployments.get("ReputationKeeper");
      expect(typeof d.metadata).to.equal("string");
      const got = await R.recordOne(reader, { name: "ReputationKeeper", address: d.address, candidates: [d.metadata] });
      expect(got.ok, got.problem).to.equal(true);
      // and it is still recorded with the merged ABI: a lens view answers at its address
      const keeper = await hre.ethers.getContractAt(d.abi, d.address);
      expect(await keeper.version()).to.equal(await core.agg.version());
    } finally {
      // the records are the plugin's, in memory for the whole run: other tests expect none
      for (const name of Object.keys(await hre.deployments.all())) await hre.deployments.delete(name);
    }
  });

  it("a contract whose code is of another build, or that has no build, is refused by name", async () => {
    const wrong = [{ name: "JuryBeacons", address: contracts[0].address }, { name: "NoSuchContract", address: contracts[0].address }];
    const { record, problems } = await R.makeRecord({ reader, chainId, contracts: wrong, project: PROJECT, out: null });
    expect(record.contracts).to.deep.equal({});
    expect(problems[0]).to.match(/^JuryBeacons: the code at .* which is none of the \d+ build\(s\) given/);
    expect(problems[1]).to.match(/^NoSuchContract: no build of it/);
  });

  it("pins each metadata file, holds the node to the CID, and the ABI comes back from the address alone", async () => {
    const ipfs = await fakeIpfs();
    const lying = await fakeIpfs({ lie: true });
    try {
      const { record, problems } = await R.makeRecord({ reader, chainId, contracts, project: PROJECT, out: null, pin: ipfs.url });
      expect(problems).to.deep.equal([]);
      expect(Object.values(record.contracts).every((r) => r.pinned === true)).to.equal(true);
      expect(ipfs.files.size).to.equal(contracts.length);

      const got = await R.abiFromAddress({ reader, address: contracts[0].address, gateway: ipfs.url });
      expect(got.cid).to.equal(record.contracts.ReputationAggregator.metadataCid);
      const agg = new hre.ethers.Contract(contracts[0].address, got.abi, hre.ethers.provider);
      expect(await agg.version()).to.equal(await core.agg.version());

      const bad = await R.makeRecord({ reader, chainId, contracts: contracts.slice(0, 1), project: PROJECT, out: null, pin: lying.url });
      expect(bad.problems[0]).to.match(/the IPFS node answered QmNotTheHashOfTheseBytes, not Qm/);
      expect(bad.record.contracts.ReputationAggregator.pinned).to.equal(undefined);
      // a gateway that has not got the file, and one that serves other bytes
      let said = null;
      try { await R.abiFromAddress({ reader, address: contracts[0].address, gateway: (await fakeIpfsEmpty()).url }); } catch (err) { said = err.message; }
      expect(said).to.match(/HTTP 404/);
      ipfs.files.set(got.cid, Buffer.from("{}"));
      said = null;
      try { await R.abiFromAddress({ reader, address: contracts[0].address, gateway: ipfs.url }); } catch (err) { said = err.message; }
      expect(said).to.match(/are not those/);
    } finally {
      await ipfs.close();
      await lying.close();
      for (const s of extra) await s.close();
    }
  });
});

const extra = [];
async function fakeIpfsEmpty() {
  const s = await fakeIpfs();
  extra.push(s);
  return s;
}
