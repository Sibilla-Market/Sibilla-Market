import { createPublicClient, createWalletClient, defineChain, http, keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FEED_ABI, EXCHANGE_ABI } from "./abi.js";

export const TYPES = {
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

/** Our market id for a HIP-4 outcome instance. */
export const marketIdOf = (outcome) => keccak256(stringToHex(`hip4:${Number(outcome)}`));

export function chainOf(env) {
  return defineChain({
    id: Number(env.CHAIN_ID),
    name: env.CHAIN_NAME || "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [env.RPC_URL] } },
  });
}

export function domainOf(env) {
  return {
    name: "Sibilla",
    version: "1",
    chainId: Number(env.CHAIN_ID),
    verifyingContract: env.FEED_ADDRESS,
  };
}

export function signerAccount(env) {
  if (!env.SIGNER_KEY) throw new Error("SIGNER_KEY is not set");
  return privateKeyToAccount(env.SIGNER_KEY);
}

export function clients(env) {
  const chain = chainOf(env);
  const transport = http(env.RPC_URL);
  const account = signerAccount(env);
  return {
    account,
    pub: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ chain, transport, account }),
  };
}

export async function signQuote(env, marketId, mid, timestamp) {
  const account = signerAccount(env);
  return account.signTypedData({
    domain: domainOf(env),
    types: { Quote: TYPES.Quote },
    primaryType: "Quote",
    message: { marketId, mid, timestamp: BigInt(timestamp) },
  });
}

export async function signMarket(env, marketId, closeTime, question) {
  const account = signerAccount(env);
  return account.signTypedData({
    domain: domainOf(env),
    types: { MarketSpec: TYPES.MarketSpec },
    primaryType: "MarketSpec",
    message: { marketId, closeTime: BigInt(closeTime), questionHash: keccak256(stringToHex(question)) },
  });
}

export async function signResult(env, marketId, yesFraction, timestamp) {
  const account = signerAccount(env);
  return account.signTypedData({
    domain: domainOf(env),
    types: { Result: TYPES.Result },
    primaryType: "Result",
    message: { marketId, yesFraction, timestamp: BigInt(timestamp) },
  });
}

async function send(c, address, abi, functionName, args) {
  let request;
  try {
    ({ request } = await c.pub.simulateContract({ account: c.account, address, abi, functionName, args }));
  } catch (e) {
    const name = e?.walk?.((x) => x?.data?.errorName)?.data?.errorName;
    throw new Error(`${functionName} would revert${name ? ` (${name})` : ""}`);
  }
  const hash = await c.wallet.writeContract(request);
  const receipt = await c.pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`${functionName} failed in ${hash}`);
  return hash;
}

export async function openMarketOnchain(env, c, marketId, closeTime, question) {
  const sig = await signMarket(env, marketId, closeTime, question);
  return send(c, env.FEED_ADDRESS, FEED_ABI, "openMarket", [marketId, BigInt(closeTime), question, sig]);
}

export async function proposeResultOnchain(env, c, marketId, yesFraction) {
  const ts = Math.floor(Date.now() / 1000) - 2;
  const sig = await signResult(env, marketId, yesFraction, ts);
  return send(c, env.FEED_ADDRESS, FEED_ABI, "proposeResult", [marketId, yesFraction, BigInt(ts), sig]);
}

export async function finalizeOnchain(env, c, marketId) {
  return send(c, env.FEED_ADDRESS, FEED_ABI, "finalizeResult", [marketId]);
}

export async function settleVaultOnchain(env, c, marketId) {
  return send(c, env.EXCHANGE_ADDRESS, EXCHANGE_ABI, "settleVault", [marketId]);
}

export async function marketState(env, c, marketId) {
  const m = await c.pub.readContract({
    address: env.FEED_ADDRESS,
    abi: FEED_ABI,
    functionName: "markets",
    args: [marketId],
  });
  // [closeTime, exists, hasProposal, challengeUsed, finalized, yesFraction, proposedAt]
  return {
    closeTime: Number(m[0]),
    exists: m[1],
    hasProposal: m[2],
    challengeUsed: m[3],
    finalized: m[4],
    yesFraction: Number(m[5]),
    proposedAt: Number(m[6]),
  };
}
