// Makes a fresh wallet for the signer bot. Run on your own computer:  node scripts/new-wallet.mjs
// Keep the private key secret. Put it in Cloudflare with:  npx wrangler secret put SIGNER_KEY
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
const key = generatePrivateKey();
const account = privateKeyToAccount(key);
console.log("\nBot wallet address :", account.address);
console.log("Private key (SECRET):", key);
console.log("\nSend a little ETH to the address for gas. Never share the private key.\n");
