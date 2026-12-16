const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const ONE = 1_000_000n;
const USD = (n) => BigInt(Math.round(n * 1e6));

async function deploy() {
  const [owner, signer, manager, alice, bob, carol, outsider] = await ethers.getSigners();
  const usd = await (await ethers.getContractFactory("MockUSD")).deploy();
  const feed = await (await ethers.getContractFactory("PriceFeed")).deploy(owner.address, signer.address);
  const ex = await (await ethers.getContractFactory("Exchange")).deploy(
    await usd.getAddress(),
    await feed.getAddress(),
    manager.address
  );
  const exAddr = await ex.getAddress();
  for (const u of [manager, alice, bob, carol, outsider]) {
    await usd.mint(u.address, USD(1_000_000));
    await usd.connect(u).approve(exAddr, ethers.MaxUint256);
  }
  const domain = {
    name: "Sibilla",
    version: "1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await feed.getAddress(),
  };
  return { owner, signer, manager, alice, bob, carol, outsider, usd, feed, ex, domain };
}

const T = {
  Quote: [
    { name: "marketId", type: "bytes32" },
    { name: "mid", type: "uint32" },
    { name: "timestamp", type: "uint64" },
  ],
  MarketSpec: [
    { name: "marketId", type: "bytes32" },
    { name: "closeTime", type: "uint64" },
    { name: "questionHash", type: "bytes32" },
  ],
  Result: [
    { name: "marketId", type: "bytes32" },
    { name: "yesFraction", type: "uint32" },
    { name: "timestamp", type: "uint64" },
  ],
};

const mid = (label) => ethers.id(label);

async function openMarket(ctx, label, secondsOpen = 86400, question = label) {
  const marketId = mid(label);
  const closeTime = BigInt(await time.latest()) + BigInt(secondsOpen);
  const sig = await ctx.signer.signTypedData(ctx.domain, { MarketSpec: T.MarketSpec }, {
    marketId,
    closeTime,
    questionHash: ethers.keccak256(ethers.toUtf8Bytes(question)),
  });
  await ctx.feed.openMarket(marketId, closeTime, question, sig);
  return { marketId, closeTime };
}

async function quote(ctx, marketId, price, opts = {}) {
  const timestamp = opts.timestamp ?? BigInt(await time.latest());
  const who = opts.by ?? ctx.signer;
  const sig = await who.signTypedData(ctx.domain, { Quote: T.Quote }, { marketId, mid: price, timestamp });
  return { mid: price, timestamp, sig };
}

async function postResult(ctx, marketId, yesFraction, opts = {}) {
  const timestamp = BigInt(await time.latest());
  const who = opts.by ?? ctx.signer;
  const sig = await who.signTypedData(ctx.domain, { Result: T.Result }, { marketId, yesFraction, timestamp });
  return ctx.feed.proposeResult(marketId, yesFraction, timestamp, sig);
}

/// Every stablecoin unit in the exchange is accounted for.
async function checkBooks(ctx, marketIds) {
  const bal = await ctx.usd.balanceOf(await ctx.ex.getAddress());
  let locked = 0n;
  for (const id of marketIds) locked += (await ctx.ex.books(id)).locked;
  const accounted =
    (await ctx.ex.vaultFree()) + (await ctx.ex.teamAccrued()) + (await ctx.ex.parlayLocked()) + locked;
  return { bal, accounted };
}

module.exports = { deploy, openMarket, quote, postResult, checkBooks, ONE, USD, T, mid, time };
