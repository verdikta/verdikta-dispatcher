// scripts/estimate-deploy-cost.js
// What a v2 deployment costs on an OP Stack chain (L2 execution + L1 data), contract by contract.
// run this way: npx hardhat run scripts/estimate-deploy-cost.js --network base_sepolia
//
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const hre = require("hardhat");
const { ethers } = hre;

// OP Stack GasPriceOracle (for L1 fee estimation)
const ORACLE_ABI = [
  "function getL1Fee(bytes) view returns (uint256)",
  "function getL1FeeUpperBound(bytes) view returns (uint256)"
];
const ORACLE_ADDR = "0x420000000000000000000000000000000000000F";

async function estimate(factoryName, constructorArgs = [], libraries = undefined) {
  const [deployer] = await ethers.getSigners();
  const Factory = libraries
    ? await ethers.getContractFactory(factoryName, { signer: deployer, libraries })
    : await ethers.getContractFactory(factoryName, deployer);

  // Prepare the deploy tx
  const unsigned = await Factory.getDeployTransaction(...constructorArgs);
  const data = unsigned.data;

  // L2 execution cost
  const gasLimit = await ethers.provider.estimateGas({ ...unsigned, from: deployer.address });
  const feeData  = await ethers.provider.getFeeData();
  const l2FeeWei = gasLimit * (feeData.maxFeePerGas ?? feeData.gasPrice);

  // L1 data cost
  const oracle = new ethers.Contract(ORACLE_ADDR, ORACLE_ABI, ethers.provider);
  let l1FeeWei;
  try {
    l1FeeWei = await oracle.getL1Fee(data);
  } catch {
    l1FeeWei = oracle.getL1FeeUpperBound ? await oracle.getL1FeeUpperBound(data) : 0n;
  }

  const totalWei = l2FeeWei + l1FeeWei;
  return {
    gasLimit: gasLimit.toString(),
    l2FeeEth: ethers.formatEther(l2FeeWei),
    l1FeeEth: ethers.formatEther(l1FeeWei),
    totalEth: ethers.formatEther(totalWei),
  };
}

async function main() {
  const net = hre.network.name;
  console.log("=== Estimating deploy costs on:", net, "===");

  // Constructor arguments as deploy/ passes them
  const LINK_MAP = {
    base:         "0x88Fb150BDc53A65fe94Dea0c9BA0a6dAf8C6e196",
    base_sepolia: "0xE4aB69C077896252FAFBD49EFD26B5D171A32410",
  };
  const linkAddr = LINK_MAP[net];
  if (!linkAddr) throw new Error(`No LINK token address for ${net}`);
  const tokenAddr = (net === "base"
    ? process.env.WRAPPED_VERDIKTA_TOKEN_BASE
    : process.env.WRAPPED_VERDIKTA_TOKEN_BASE_SEPOLIA) || null;
  if (!tokenAddr) throw new Error(`No WRAPPED_VERDIKTA_TOKEN set for ${net} (the keeper's constructor argument)`);

  // A v2 deployment is six contracts in five transactions (deploy/01_aggregator.js, 02_keeper.js):
  // the two libraries, the aggregator linked to them, the keeper (whose constructor creates its
  // lens, ReputationKeeperLens, so the lens is inside the keeper's figure) and JuryBeacons.
  // No constructor calls a library or the keeper, so placeholder addresses do not change the gas.
  const PLACE = (b) => "0x" + b.repeat(20);
  const rows = [
    ["AggregatorLib", await estimate("AggregatorLib", [])],
    ["ScoringLib", await estimate("ScoringLib", [])],
    ["ReputationAggregator", await estimate("ReputationAggregator", [linkAddr, ethers.ZeroAddress], {
      "contracts/AggregatorLib.sol:AggregatorLib": PLACE("11"),
      "contracts/ScoringLib.sol:ScoringLib": PLACE("22"),
    })],
    ["ReputationKeeper + lens", await estimate("ReputationKeeper", [tokenAddr])],
    ["JuryBeacons", await estimate("JuryBeacons", [PLACE("33")])],
  ];
  const sum = (k) => rows.reduce((a, [, r]) => a + parseFloat(r[k]), 0).toFixed(6);
  for (const [name, r] of rows) console.log(`${name.padEnd(24)}`, r);
  console.log("TOTAL (contracts):", { totalEth: sum("totalEth"), l1Eth: sum("l1FeeEth"), l2Eth: sum("l2FeeEth") });
  console.log("Not included: the wiring and configuration transactions (setApproved, setRoles, " +
    "JuryBeacons.setApproved, setContracts, setLimits, setParams), six small calls.");
}

main().catch((e) => { console.error(e); process.exit(1); });
