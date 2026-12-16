# Sibilla

Yes/No prediction markets on Robinhood Chain that mirror Hyperliquid HIP-4 outcome markets, with an AI terminal and a remote MCP server.

**Status: testnet preview.** Try it with play money at [sibillamarket.xyz](https://sibillamarket.xyz).

> The contracts have **not been audited**. Do not use this code with money you cannot afford to lose. Nothing here is financial advice. Sibilla is an independent project and is not affiliated with Robinhood or Hyperliquid.

## How it works

1. A Cloudflare Worker reads HIP-4 outcome markets from Hyperliquid's public API and opens matching markets onchain.
2. When someone trades, the Worker signs the current HIP-4 mid price. The contract checks the signature, and a quote expires after 45 seconds.
3. The trade is filled by a shared vault at the mid ± 1¢, plus a 2% fee. A winning share pays 1 USDG, a losing share pays 0.
4. After the market closes, the Worker posts the HIP-4 result. It becomes final after a 24-hour challenge window, and winners redeem.

Markets cover crypto prices and, on testnet, stock and index prices. Stock markets settle on the average Hyperliquid perp price over the last 60 to 90 seconds before closing. They are not shares, and not Robinhood Stock Tokens.

### What you have to trust

- **The signer.** One key signs prices and results. The contracts limit what it can do (short quote lifetime, a per-market exposure cap, the challenge window), but it is still a central point of trust.
- **Hyperliquid.** Prices and results come from its HIP-4 markets.
- **The vault.** It is the other side of every trade and can lose money. Its manager can withdraw free liquidity, but not money locked behind open positions.

## What is in this repository

| Folder | Contents |
| --- | --- |
| `contracts/` | `Exchange.sol` (trading, parlays, vault), `PriceFeed.sol` (signed prices and results), a mock USD token, and the Hardhat tests |
| `worker/src/` | Cloudflare Worker: API, keeper, quote signing, event index, MCP tools |
| `worker/public/` | The website: landing page, trading app and terminal. Plain HTML, CSS and JavaScript, no build step |
| `worker/schema.sql` | Database tables (Cloudflare D1) |

## Run the contract tests

Needs Node.js 20 or newer. The tests also check the Worker's signing code, so install both folders.

```sh
cd worker
npm ci
cd ../contracts
npm ci
npm test
```

## Run your own copy on testnet

1. Deploy `MockUSD`, `PriceFeed` and `Exchange` to Robinhood Chain Testnet (chain ID 46630). Set `DEPLOYER_KEY` in your environment; `contracts/hardhat.config.js` reads it from there.
2. In `worker/`, make a bot wallet with `node scripts/new-wallet.mjs` and send it a little test ETH. Its address is the signer you give to `PriceFeed`.
3. Create the database and its tables:
   ```sh
   npx wrangler d1 create sibilla
   npx wrangler d1 execute sibilla --remote --file schema.sql
   ```
4. Put the database ID and your contract addresses in `worker/wrangler.toml`.
5. Store the bot key as a secret, then deploy:
   ```sh
   npx wrangler secret put SIGNER_KEY
   npx wrangler deploy
   ```

Never commit a private key, an `.env` file, or an RPC URL that contains an API key. If your RPC URL is private, store it with `npx wrangler secret put RPC_URL`, remove `RPC_URL` from `wrangler.toml`, and set `PUBLIC_RPC_URL` to a public RPC, because that is the one browsers receive.

## Testnet contracts

| Contract | Address on Robinhood Chain Testnet |
| --- | --- |
| Exchange | `0x7e9D1D21C8814Cb6D04950DeaaD1DD4B46EF34bc` |
| PriceFeed | `0xB71DAa5700A7f6FaEA79cC3F7776910C94C773AE` |
| MockUSD | `0xCC55e5996755877A266AbDCC5de6760dDAE3605E` |

## Use it from an AI assistant

The market tools are open to everyone at this MCP address:

```
https://sibillamarket.xyz/mcp/public
```

No tool can hold a key or sign a transaction. Trades are prepared as links that you open and sign in your own wallet.

## Reporting a security problem

See [SECURITY.md](SECURITY.md). Please do not open a public issue for a vulnerability.

## License

[MIT](LICENSE)
