// ReputationKeeperLens: the keeper's read-only extension. The keeper serves the lens's views and
// constants at its own address (fallback -> static frame -> delegatecall), so the lens must read the
// keeper's storage exactly as the keeper lays it out, and must never be a write path.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const H = require("./helpers");

async function layoutOf(name, file) {
  const info = await hre.artifacts.getBuildInfo(`contracts/${file}.sol:${name}`);
  return info.output.contracts[`contracts/${file}.sol`][name].storageLayout;
}

describe("keeper lens", function () {
  it("the lens lays out storage exactly as the keeper does", async () => {
    const k = await layoutOf("ReputationKeeper", "ReputationKeeper");
    const l = await layoutOf("ReputationKeeperLens", "ReputationKeeperLens");
    // type ids carry AST numbers, which are the same in one compilation; struct members are compared too
    const flat = (lay) => lay.storage.map((v) => [v.label, v.slot, v.offset, v.type.replace(/\d+_storage/g, "_storage")]);
    const [fk, fl] = [flat(k), flat(l)];
    expect(fk.length).to.be.greaterThan(15);
    // slot 0 is Ownable's owner in the keeper and a placeholder of the same type in the lens
    expect(fk[0].slice(1)).to.deep.equal(fl[0].slice(1));
    expect(fk[0][0]).to.equal("_owner");
    expect(fl.slice(1)).to.deep.equal(fk.slice(1));
    const members = (lay) => Object.fromEntries(Object.entries(lay.types)
      .filter(([, t]) => t.members)
      .map(([id, t]) => [id.replace(/\d+_storage/g, "_storage"), t.members.map((m) => [m.label, m.slot, m.offset, m.type.replace(/\d+_storage/g, "_storage")])]));
    expect(members(l)).to.deep.equal(members(k));
  });

  it("every lens function is view or pure, and none shares a selector with a different keeper function", async () => {
    const lens = new ethers.Interface((await hre.artifacts.readArtifact("ReputationKeeperLens")).abi);
    const own = new ethers.Interface((await hre.artifacts.readArtifact("ReputationKeeper")).abi);
    const fns = lens.fragments.filter((f) => f.type === "function");
    expect(fns.length).to.be.greaterThan(30);
    for (const f of fns) expect(["view", "pure"], f.name).to.include(f.stateMutability);
    const ownBySel = Object.fromEntries(own.fragments.filter((f) => f.type === "function").map((f) => [f.selector, f.format("sighash")]));
    for (const f of fns) if (ownBySel[f.selector]) expect(ownBySel[f.selector], f.name).to.equal(f.format("sighash"));
  });

  it("serves the lens's views and constants at the keeper's address", async () => {
    const { keeper } = await H.deployCore();
    expect(await keeper.lens()).to.not.equal(ethers.ZeroAddress);
    expect(await keeper.registryLength()).to.equal(0n);
    expect(await keeper.classStats(128)).to.deep.equal([0n, 0n, 0n]);
    expect([await keeper.T_DELIVERED(), await keeper.C_COMMITTED(), await keeper.ROLE_SELECT()]).to.deep.equal([1n, 128n, 2n]);
    expect([await keeper.MIN_UNBONDING(), await keeper.MAX_DRAW_AGE(), await keeper.MIN_EVICT_AFTER()])
      .to.deep.equal([172800n, 86400n, 90000n]);
    expect(await keeper.DEAD()).to.equal("0x000000000000000000000000000000000000dEaD");
    // the same answers as the keeper's own state
    expect(await keeper.approvedContracts(await keeper.owner())).to.equal(false);
    await keeper.setApproved(await keeper.owner(), true);
    expect(await keeper.approvedContracts(await keeper.owner())).to.equal(true);
  });

  it("is never a write path: lensDelegate refuses outside callers, and an unknown selector changes nothing", async () => {
    const { keeper } = await H.deployCore();
    const [, stranger] = await ethers.getSigners();
    const data = keeper.interface.encodeFunctionData("registryLength");
    await expect(keeper.connect(stranger).lensDelegate(data)).to.be.revertedWithCustomError(keeper, "NotApproved");
    await expect(keeper.lensDelegate(data)).to.be.revertedWithCustomError(keeper, "NotApproved");
    // a selector neither contract has: the lens reverts, and so does the keeper
    await expect(stranger.sendTransaction({ to: keeper.target, data: "0xdeadbeef" })).to.be.reverted;
    // ETH with a lens call is refused (the fallback is not payable)
    await expect(stranger.sendTransaction({ to: keeper.target, data, value: 1n })).to.be.reverted;
    // the lens at its own address reads its own (empty) storage: nothing of the keeper's
    const lens = new ethers.Contract(await keeper.lens(), keeper.interface, stranger);
    await keeper.setApproved(stranger.address, true);
    expect(await lens.approvedContracts(stranger.address)).to.equal(false);
  });
});
