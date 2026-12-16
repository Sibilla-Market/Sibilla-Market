// Terminal keys: a wallet signs a plain message, the server hands back a read-only key.
// Only a hash of the key is stored. A key can read data and keep notes; it can never move funds.
import { verifyMessage, getAddress } from "viem";
import { now } from "./data.js";

export function keyMessage(address, issued) {
  return (
    `Sibilla terminal key\n` +
    `Wallet: ${getAddress(address)}\n` +
    `Issued: ${new Date(issued * 1000).toISOString()}\n\n` +
    `Signing this creates a read-only key for the Sibilla terminal. Your funds stay in your wallet.`
  );
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function issueKey(env, { address, issued, signature, label }) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address || "")) throw new Error("bad address");
  if (!Number.isFinite(issued) || Math.abs(now() - issued) > 600) throw new Error("message expired, sign again");
  const ok = await verifyMessage({ address, message: keyMessage(address, issued), signature });
  if (!ok) throw new Error("signature does not match the wallet");
  const raw = crypto.getRandomValues(new Uint8Array(24));
  const key = "sib_" + [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT INTO api_keys (key_hash, owner, label, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256hex(key), address.toLowerCase(), String(label || "").slice(0, 60), now())
    .run();
  return key;
}

export async function ownerOfKey(env, key) {
  if (!key || !/^sib_[0-9a-f]{48}$/.test(key)) return null;
  const row = await env.DB.prepare("SELECT owner FROM api_keys WHERE key_hash = ? AND revoked = 0")
    .bind(await sha256hex(key))
    .first();
  return row?.owner || null;
}

export async function revokeKey(env, key) {
  const r = await env.DB.prepare("UPDATE api_keys SET revoked = 1 WHERE key_hash = ?").bind(await sha256hex(key)).run();
  return r.meta?.changes > 0;
}
