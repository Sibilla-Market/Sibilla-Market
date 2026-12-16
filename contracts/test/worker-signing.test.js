// Checks that the signer bot's code (worker/src) produces signatures the contracts accept,
// and that HIP-4 descriptions turn into sensible questions.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const path = require("path");
const { pathToFileURL } = require("url");

const WORKER = path.resolve(__dirname, "../../worker/src");
const BOT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // hardhat account #1

describe("Signer bot code works with the contracts", function () {
  it("market specs, quotes and results signed by the bot are accepted", async function () {
    const chain = await import(pathToFileURL(path.join(WORKER, "chain.js")).href);
    const [owner, bot] = await ethers.getSigners();
    const feed = await (await ethers.getContractFactory("PriceFeed")).deploy(owner.address, bot.address);
    const env = {
      CHAIN_ID: String((await ethers.provider.getNetwork()).chainId),
      FEED_ADDRESS: await feed.getAddress(),
      SIGNER_KEY: BOT_KEY,
    };
    expect(chain.signerAccount(env).address).to.equal(bot.address);

    const marketId = chain.marketIdOf(1234);
    expect(marketId).to.equal(ethers.keccak256(ethers.toUtf8Bytes("hip4:1234")));
    const closeTime = (await time.latest()) + 7200;
    const question = "Will BTC be above $73,567 at 06:00 UTC on 13 Nov?";
    const mSig = await chain.signMarket(env, marketId, closeTime, question);
    await feed.openMarket(marketId, closeTime, question, mSig);

    const ts = await time.latest();
    const qSig = await chain.signQuote(env, marketId, 412_345, ts);
    expect(await feed.verifyQuote(marketId, 412_345, ts, qSig)).to.equal(412_345n);

    await time.increase(7201);
    const rts = await time.latest();
    const rSig = await chain.signResult(env, marketId, 1_000_000, rts);
    await feed.proposeResult(marketId, 1_000_000, rts, rSig);
    expect((await feed.markets(marketId)).hasProposal).to.equal(true);
  });

  it("turns HIP-4 descriptions into questions and close times", async function () {
    const hip4 = await import(pathToFileURL(path.join(WORKER, "hip4.js")).href);
    const o = {
      outcome: 7,
      name: "Recurring",
      description: "class:priceBinary|underlying:BTC|expiry:20261113-0600|targetPrice:73567|period:1d",
    };
    expect(hip4.parseExpiry("20261113-0600")).to.equal(Date.UTC(2026, 10, 13, 6, 0) / 1000);
    expect(hip4.questionOf(o)).to.equal("Will BTC be above $73,567 at 06:00 UTC on 13 Nov?");
    const t = { outcome: 9, name: "template:fedDecision", description: "class:policy|expiry:20261217-1900" };
    const q = [{ question: 1, name: "Fed decision", description: "title:Fed cuts rates in December", namedOutcomes: [9] }];
    expect(hip4.questionOf(t, q)).to.equal("Fed cuts rates in December: fedDecision (by 19:00 UTC on 17 Dec)?");
  });
});
