// The ABI to call ReputationKeeper with: its own, plus ReputationKeeperLens's views and constants,
// which the keeper serves at its own address through its fallback. The compiled ReputationKeeper
// artifact alone lacks the lens's functions (getArbiter, isFrozen, classStats, ...).
function keeperAbi(hre) {
  const own = hre.artifacts.readArtifactSync("ReputationKeeper").abi;
  const lens = hre.artifacts.readArtifactSync("ReputationKeeperLens").abi;
  const key = (f) => `${f.type}:${f.name || ""}(${(f.inputs || []).map((i) => i.type).join(",")})`;
  const seen = new Set(own.map(key));
  // the keeper's own fragment wins; the lens's constructor is not callable at the keeper
  return [...own, ...lens.filter((f) => f.type !== "constructor" && !seen.has(key(f)))];
}

/** A factory that deploys ReputationKeeper and returns it with the merged ABI. */
async function keeperFactory(hre, signer) {
  const { bytecode } = hre.artifacts.readArtifactSync("ReputationKeeper");
  return new hre.ethers.ContractFactory(keeperAbi(hre), bytecode, signer || (await hre.ethers.getSigners())[0]);
}

module.exports = { keeperAbi, keeperFactory };
