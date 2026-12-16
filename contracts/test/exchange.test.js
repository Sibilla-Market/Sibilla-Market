const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deploy, openMarket, quote, postResult, checkBooks, ONE, USD, T, mid, time } = require("./helpers");

describe("PriceFeed: markets, quotes, results", function () {
  it("opens a market only with the signer's signature", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "BTC above 100k");
    expect((await ctx.feed.markets(marketId)).exists).to.equal(true);

    const id2 = mid("fake");
    const close = BigInt(await time.latest()) + 3600n;
    const badSig = await ctx.outsider.signTypedData(ctx.domain, { MarketSpec: T.MarketSpec }, {
      marketId: id2,
      closeTime: close,
      questionHash: require("hardhat").ethers.id("fake"),
    });
    await expect(ctx.feed.openMarket(id2, close, "fake", badSig)).to.be.revertedWithCustomError(
      ctx.feed,
      "BadSignature"
    );
    await expect(openMarket(ctx, "BTC above 100k")).to.be.revertedWithCustomError(ctx.feed, "MarketExists");
  });

  it("rejects stale, future, forged and frozen quotes", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));

    const old = await quote(ctx, marketId, 400_000, { timestamp: BigInt(await time.latest()) - 60n });
    await expect(ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, old)).to.be.revertedWithCustomError(
      ctx.feed,
      "QuoteExpired"
    );
    const future = await quote(ctx, marketId, 400_000, { timestamp: BigInt(await time.latest()) + 60n });
    await expect(ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, future)).to.be.revertedWithCustomError(
      ctx.feed,
      "QuoteFromFuture"
    );
    const forged = await quote(ctx, marketId, 400_000, { by: ctx.outsider });
    await expect(ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, forged)).to.be.revertedWithCustomError(
      ctx.feed,
      "BadSignature"
    );
    await ctx.feed.connect(ctx.owner).setFrozen(true);
    const fresh = await quote(ctx, marketId, 400_000);
    await expect(ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, fresh)).to.be.revertedWithCustomError(
      ctx.feed,
      "PricesFrozen"
    );
  });

  it("result waits 24h, can be challenged once, then becomes final", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m", 3600);
    await expect(postResult(ctx, marketId, 1_000_000)).to.be.revertedWithCustomError(ctx.feed, "MarketNotClosed");
    await time.increase(3601);
    await postResult(ctx, marketId, 0); // wrong result
    await expect(ctx.feed.finalizeResult(marketId)).to.be.revertedWithCustomError(ctx.feed, "WindowOpen");
    await ctx.feed.connect(ctx.outsider).challengeResult(marketId);
    await postResult(ctx, marketId, 1_000_000); // corrected
    await expect(ctx.feed.connect(ctx.outsider).challengeResult(marketId)).to.be.revertedWithCustomError(
      ctx.feed,
      "ChallengeUsed"
    );
    await time.increase(24 * 3600);
    await ctx.feed.finalizeResult(marketId);
    const [final, f] = await ctx.feed.resultOf(marketId);
    expect(final).to.equal(true);
    expect(f).to.equal(1_000_000n);
  });

  it("signer change needs a 2-day notice; freezing pauses trading only", async function () {
    const ctx = await loadFixture(deploy);
    await expect(ctx.feed.connect(ctx.outsider).announceSigner(ctx.outsider.address)).to.be.revertedWithCustomError(
      ctx.feed,
      "NotOwner"
    );
    await ctx.feed.connect(ctx.owner).announceSigner(ctx.carol.address);
    await expect(ctx.feed.applySigner()).to.be.revertedWithCustomError(ctx.feed, "NoticeNotOver");
    await time.increase(2 * 24 * 3600);
    await ctx.feed.connect(ctx.outsider).applySigner();
    expect(await ctx.feed.signer()).to.equal(ctx.carol.address);

    // freeze: results still work
    const c2 = { ...ctx, signer: ctx.carol };
    const { marketId } = await openMarket(c2, "m", 60);
    await ctx.feed.connect(ctx.owner).setFrozen(true);
    await time.increase(61);
    await postResult(c2, marketId, 1_000_000);
  });
});

describe("Exchange: trading against the vault", function () {
  it("buy: you pay p + 2%, the vault adds 1 - p, the full dollar is locked", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));

    const before = await ctx.usd.balanceOf(ctx.alice.address);
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(100), 410_000, await quote(ctx, marketId, 400_000));
    const paid = before - (await ctx.usd.balanceOf(ctx.alice.address));

    expect(paid).to.equal(USD(41) + USD(0.82)); // 41 for the shares + 2% fee
    expect(await ctx.ex.yesOf(marketId, ctx.alice.address)).to.equal(USD(100));
    const b = await ctx.ex.books(marketId);
    expect(b.locked).to.equal(USD(100));
    expect(b.vaultNo).to.equal(USD(100));
    expect(await ctx.ex.vaultFree()).to.equal(USD(1000) - USD(59) + USD(0.41));
    expect(await ctx.ex.teamAccrued()).to.equal(USD(0.41));
    const { bal, accounted } = await checkBooks(ctx, [marketId]);
    expect(bal).to.equal(accounted);
  });

  it("sell back: vault pays mid - 1 cent, matching pairs return to the vault", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(100), ONE, await quote(ctx, marketId, 400_000));

    const before = await ctx.usd.balanceOf(ctx.alice.address);
    await ctx.ex.connect(ctx.alice).sell(marketId, true, USD(50), 490_000, await quote(ctx, marketId, 500_000));
    const got = (await ctx.usd.balanceOf(ctx.alice.address)) - before;
    expect(got).to.equal(USD(24.5) - USD(0.49));

    const b = await ctx.ex.books(marketId);
    expect(b.vaultYes).to.equal(0n);
    expect(b.vaultNo).to.equal(USD(50));
    expect(b.locked).to.equal(USD(50));
    const { bal, accounted } = await checkBooks(ctx, [marketId]);
    expect(bal).to.equal(accounted);

    await expect(
      ctx.ex.connect(ctx.alice).sell(marketId, true, USD(51), 0, await quote(ctx, marketId, 500_000))
    ).to.be.revertedWithCustomError(ctx.ex, "InsufficientShares");
  });

  it("slippage and price-range guards", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));
    await expect(
      ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), 409_999, await quote(ctx, marketId, 400_000))
    ).to.be.revertedWithCustomError(ctx.ex, "Slippage");
    await expect(
      ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, await quote(ctx, marketId, 985_000))
    ).to.be.revertedWithCustomError(ctx.ex, "PriceOutOfRange");
  });

  it("vault position in one market is capped at a tenth of the vault", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.manager).deposit(USD(100));
    await expect(
      ctx.ex.connect(ctx.alice).buy(marketId, true, USD(11), ONE, await quote(ctx, marketId, 500_000))
    ).to.be.revertedWithCustomError(ctx.ex, "ExposureCap");
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, await quote(ctx, marketId, 500_000));
  });

  it("no trading after close; redeem after final; vault settles its side", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m", 3600);
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(100), ONE, await quote(ctx, marketId, 400_000));
    await ctx.ex.connect(ctx.bob).buy(marketId, false, USD(50), ONE, await quote(ctx, marketId, 400_000));

    await time.increase(3601);
    await expect(
      ctx.ex.connect(ctx.alice).buy(marketId, true, USD(1), ONE, await quote(ctx, marketId, 400_000))
    ).to.be.revertedWithCustomError(ctx.ex, "MarketClosed");
    await expect(ctx.ex.connect(ctx.alice).redeem(marketId)).to.be.revertedWithCustomError(ctx.ex, "NotFinal");

    await postResult(ctx, marketId, 1_000_000);
    await time.increase(24 * 3600);
    await ctx.feed.finalizeResult(marketId);

    const a0 = await ctx.usd.balanceOf(ctx.alice.address);
    await ctx.ex.connect(ctx.alice).redeem(marketId);
    expect((await ctx.usd.balanceOf(ctx.alice.address)) - a0).to.equal(USD(100));
    await ctx.ex.connect(ctx.bob).redeem(marketId); // No lost: pays 0
    await ctx.ex.connect(ctx.outsider).settleVault(marketId);
    await expect(ctx.ex.settleVault(marketId)).to.be.revertedWithCustomError(ctx.ex, "AlreadySettled");
    expect((await ctx.ex.books(marketId)).locked).to.equal(0n);
    const { bal, accounted } = await checkBooks(ctx, [marketId]);
    expect(bal).to.equal(accounted);
  });

  it("fractional results pay each side its share", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m", 3600);
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(100), ONE, await quote(ctx, marketId, 400_000));
    await ctx.ex.connect(ctx.bob).buy(marketId, false, USD(50), ONE, await quote(ctx, marketId, 400_000));
    await time.increase(3601);
    await postResult(ctx, marketId, 300_000);
    await time.increase(24 * 3600);
    await ctx.feed.finalizeResult(marketId);
    const a0 = await ctx.usd.balanceOf(ctx.alice.address);
    const b0 = await ctx.usd.balanceOf(ctx.bob.address);
    await ctx.ex.connect(ctx.alice).redeem(marketId);
    await ctx.ex.connect(ctx.bob).redeem(marketId);
    expect((await ctx.usd.balanceOf(ctx.alice.address)) - a0).to.equal(USD(30));
    expect((await ctx.usd.balanceOf(ctx.bob.address)) - b0).to.equal(USD(35));
  });
});

describe("Exchange: parlays", function () {
  it("pays stake / (p1 * p2) when every leg wins, nothing when one loses", async function () {
    const ctx = await loadFixture(deploy);
    const A = await openMarket(ctx, "A", 3600);
    const B = await openMarket(ctx, "B", 3600);
    await ctx.ex.connect(ctx.manager).deposit(USD(1000));

    const qa = await quote(ctx, A.marketId, 500_000);
    const qb = await quote(ctx, B.marketId, 500_000);
    // alice: Yes A + Yes B ; bob: Yes A + No B
    await ctx.ex.connect(ctx.alice).buyParlay([A.marketId, B.marketId], 0, USD(10), 0, [qa, qb]);
    await ctx.ex.connect(ctx.bob).buyParlay([A.marketId, B.marketId], 2, USD(10), 0, [qa, qb]);
    const p0 = await ctx.ex.getParlay(0);
    expect(p0.payout).to.equal((USD(10) * ONE) / 260_100n);

    await expect(
      ctx.ex.connect(ctx.alice).buyParlay([A.marketId, A.marketId], 0, USD(1), 0, [qa, qa])
    ).to.be.revertedWithCustomError(ctx.ex, "DuplicateLeg");

    await time.increase(3601);
    await postResult(ctx, A.marketId, 1_000_000);
    await postResult(ctx, B.marketId, 1_000_000);
    await time.increase(24 * 3600);
    await ctx.feed.finalizeResult(A.marketId);
    await ctx.feed.finalizeResult(B.marketId);

    const a0 = await ctx.usd.balanceOf(ctx.alice.address);
    const b0 = await ctx.usd.balanceOf(ctx.bob.address);
    await ctx.ex.connect(ctx.outsider).settleParlay(0);
    await ctx.ex.connect(ctx.outsider).settleParlay(1);
    expect((await ctx.usd.balanceOf(ctx.alice.address)) - a0).to.equal(p0.payout);
    expect((await ctx.usd.balanceOf(ctx.bob.address)) - b0).to.equal(0n);
    expect(await ctx.ex.parlayLocked()).to.equal(0n);
    expect(await ctx.ex.vaultAtRisk()).to.equal(0n);
    const { bal, accounted } = await checkBooks(ctx, [A.marketId, B.marketId]);
    expect(bal).to.equal(accounted);
  });
});

describe("Vault manager powers are limited", function () {
  it("can only take out free liquidity and team fees", async function () {
    const ctx = await loadFixture(deploy);
    const { marketId } = await openMarket(ctx, "m");
    await ctx.ex.connect(ctx.outsider).deposit(USD(100)); // anyone can top up
    await ctx.ex.connect(ctx.alice).buy(marketId, true, USD(10), ONE, await quote(ctx, marketId, 500_000));
    await expect(ctx.ex.connect(ctx.outsider).withdraw(1, ctx.outsider.address)).to.be.revertedWithCustomError(
      ctx.ex,
      "NotVaultManager"
    );
    const free = await ctx.ex.vaultFree();
    await expect(ctx.ex.connect(ctx.manager).withdraw(free + 1n, ctx.manager.address)).to.be.revertedWithCustomError(
      ctx.ex,
      "VaultTooSmall"
    );
    await ctx.ex.connect(ctx.manager).withdraw(free, ctx.manager.address);
    await ctx.ex.connect(ctx.manager).claimTeamFees(ctx.manager.address);
    // alice's dollar is still fully backed
    expect((await ctx.ex.books(marketId)).locked).to.equal(USD(10));
    const { bal, accounted } = await checkBooks(ctx, [marketId]);
    expect(bal).to.equal(accounted);
  });
});

// ---------------------------------------------------------------- random histories
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EXPECTED = new Set([
  "ExposureCap",
  "VaultTooSmall",
  "InsufficientShares",
  "PriceOutOfRange",
  "NoEdge",
  "ZeroAmount",
]);

async function tryTx(ctx, p, stats) {
  try {
    await p;
    if (stats) stats.ok++;
    return true;
  } catch (e) {
    const data = e?.data ?? e?.error?.data;
    let name = null;
    try {
      name = ctx.ex.interface.parseError(data)?.name;
    } catch (_) {}
    if (name && EXPECTED.has(name)) {
      if (stats) stats.refused++;
      return false;
    }
    throw e;
  }
}

const HISTORIES = Number(process.env.HISTORIES || 128);

describe(`Random histories (${HISTORIES}): every share stays backed to the last unit`, function () {
  it("keeps the books balanced through trades, parlays and settlement", async function () {
    let ok = 0, refused = 0;
    for (let h = 0; h < HISTORIES; h++) {
      const r = rng(1000 + h);
      const ctx = await loadFixture(deploy);
      const users = [ctx.alice, ctx.bob, ctx.carol];
      const markets = [];
      for (let i = 0; i < 3; i++) markets.push((await openMarket(ctx, `h${h}m${i}`, 3600)).marketId);
      await ctx.ex.connect(ctx.manager).deposit(USD(50 + Math.floor(r() * 500)));

      const stats = { ok: 0, refused: 0 };
      const ops = 20 + Math.floor(r() * 20);
      for (let k = 0; k < ops; k++) {
        const u = users[Math.floor(r() * users.length)];
        const m = markets[Math.floor(r() * markets.length)];
        const price = 20_000 + Math.floor(r() * 960_000);
        const yes = r() < 0.5;
        const kind = r();
        if (kind < 0.5) {
          const shares = BigInt(1 + Math.floor(r() * 20_000_000));
          await tryTx(ctx, ctx.ex.connect(u).buy(m, yes, shares, ONE, await quote(ctx, m, price)), stats);
        } else if (kind < 0.85) {
          const held = yes ? await ctx.ex.yesOf(m, u.address) : await ctx.ex.noOf(m, u.address);
          if (held > 0n) {
            const shares = 1n + BigInt(Math.floor(r() * Number(held)));
            await tryTx(ctx, ctx.ex.connect(u).sell(m, yes, shares, 0, await quote(ctx, m, price)), stats);
          }
        } else {
          const legs = 2 + Math.floor(r() * 2);
          const ids = markets.slice(0, legs);
          const qs = [];
          for (const id of ids) qs.push(await quote(ctx, id, 20_000 + Math.floor(r() * 960_000)));
          await tryTx(
            ctx,
            ctx.ex.connect(u).buyParlay(ids, Math.floor(r() * 8), BigInt(1 + Math.floor(r() * 5_000_000)), 0, qs),
            stats
          );
        }
        const { bal, accounted } = await checkBooks(ctx, markets);
        expect(bal, `history ${h} op ${k}`).to.equal(accounted);
      }

      // settle everything
      await time.increase(3601);
      for (const m of markets) {
        const roll = r();
        const f = roll < 0.4 ? 1_000_000 : roll < 0.8 ? 0 : Math.floor(r() * 1_000_000);
        await postResult(ctx, m, f);
      }
      await time.increase(24 * 3600);
      for (const m of markets) await ctx.feed.finalizeResult(m);
      for (const m of markets) {
        for (const u of users) {
          if ((await ctx.ex.yesOf(m, u.address)) > 0n || (await ctx.ex.noOf(m, u.address)) > 0n) {
            await ctx.ex.connect(u).redeem(m);
          }
        }
        await ctx.ex.settleVault(m);
        // only rounding dust may stay behind: at most one unit per holder
        expect((await ctx.ex.books(m)).locked, `dust h${h}`).to.be.lte(4n);
      }
      const n = await ctx.ex.parlayCount();
      for (let i = 0n; i < n; i++) await ctx.ex.settleParlay(i);
      expect(await ctx.ex.parlayLocked()).to.equal(0n);
      expect(await ctx.ex.vaultAtRisk()).to.equal(0n);
      const { bal, accounted } = await checkBooks(ctx, markets);
      expect(bal, `final h${h}`).to.equal(accounted);
      ok += stats.ok;
      refused += stats.refused;
    }
    console.log(`      ${ok} trades went through, ${refused} were refused by a safety rule`);
  });
});
