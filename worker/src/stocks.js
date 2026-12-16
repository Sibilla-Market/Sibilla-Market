// Stocks and indexes Sibilla can mirror from HIP-4, and the Robinhood Stock Token for each.
//
// Token addresses come from Robinhood's own registry (https://api.robinhood.com/rhj/assets, chain 4663),
// read on 16 Dec 2026. A token with the same ticker at another address is NOT a Robinhood Stock Token.
// Each ticker's Hyperliquid perp (xyz:<ticker>) was within 3% of the Robinhood price that day, so both
// names mean the same company. Check that again before adding a ticker.

/** Robinhood Stock Tokens always live on Robinhood Chain mainnet, also when Sibilla runs on testnet. */
export const STOCK_CHAIN_RPC = "https://rpc.mainnet.chain.robinhood.com";

export const STOCK_TOKENS = {
  TSLA: { name: "Tesla", token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d" },
  NVDA: { name: "NVIDIA", token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC" },
  INTC: { name: "Intel", token: "0xc72b96e0E48ecd4DC75E1e45396e26300BC39681" },
  PLTR: { name: "Palantir Technologies", token: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A" },
  COIN: { name: "Coinbase", token: "0x6330D8C3178a418788dF01a47479c0ce7CCF450b" },
  META: { name: "Meta Platforms", token: "0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35" },
  AAPL: { name: "Apple", token: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9" },
  MSFT: { name: "Microsoft", token: "0xe93237C50D904957Cf27E7B1133b510C669c2e74" },
  ORCL: { name: "Oracle", token: "0xb0992820E760d836549ba69BC7598b4af75dEE03" },
  GOOGL: { name: "Alphabet Class A", token: "0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3" },
  AMZN: { name: "Amazon", token: "0x12f190a9F9d7D37a250758b26824B97CE941bF54" },
  AMD: { name: "AMD", token: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC" },
  MU: { name: "Micron Technology", token: "0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD" },
  SNDK: { name: "Sandisk Corporation", token: "0xB90A19fF0Af67f7779afF50A882A9CfF42446400" },
  MSTR: { name: "Strategy Inc.", token: "0xec262a75e413fAfD0dF80480274532C79D42da09" },
  CRCL: { name: "Circle Internet Group", token: "0xdF0992E440dD0be65BD8439b609d6D4366bf1CB5" },
  NFLX: { name: "Netflix", token: "0xE0444EF8BF4eD74f74FD73686e2ddF4C1c5591E8" },
  COST: { name: "Costco", token: "0x4EA005168D7F09a7A0Ba9D1DEf21a479950E44C2" },
  LLY: { name: "Eli Lilly", token: "0x8005d266423c7ea827372c9c864491e5786600ea" },
  TSM: { name: "Taiwan Semiconductor Manufacturing", token: "0x58FfE4a942d3885bAa22D7520691F611EF09e7AA" },
  RIVN: { name: "Rivian Automotive", token: "0xB1BF26c1D20ff267A4f93550d1E0d06ac40a114B" },
  BABA: { name: "Alibaba", token: "0xad25Ac6C84D497db898fa1E8387bf6Af3532a1c4" },
  USAR: { name: "USA Rare Earth", token: "0xd917B029C761D264c6A312BBbcDA868658eF86a6" },
  CRWV: { name: "CoreWeave", token: "0x5f10A1C971B69e47e059e1dC91901B59b3fB49C3" },
  GME: { name: "GameStop", token: "0x1b0E319c6A659F002271B69dB8A7df2F911c153E" },
  EWY: { name: "iShares MSCI South Korea fund", token: "0x7f0aBeF0C07280F82c6a08ead09dEd6BAE2C13Fc" },
  HIMS: { name: "Hims & Hers Health", token: "0xCceE82fE024c36fA15E1005edE3E9e4787e23D09" },
  DKNG: { name: "DraftKings", token: "0x0ef754390Ff70Ee1F2326B3be86f3E51BD0e425c" },
  LITE: { name: "Lumentum", token: "0x8eF20885F94e3D9bc7eB3080279188Bd5ED7c08C" },
  MRVL: { name: "Marvell Technology", token: "0x62fd0668e10D8B72339BE2DCF7643001688ff13B" },
  RKLB: { name: "Rocket Lab Corporation", token: "0x3b14C39E89D60D627b42a1A4CA45b5bb45Fc12e2" },
  CBRS: { name: "Cerebras Systems", token: "0x5c90450Bbb4273D7b2f17CF6917AEB237A569679" },
  ZM: { name: "Zoom", token: "0x44c4F142009036cF477eD2d09932051843137CF1" },
  EWT: { name: "iShares MSCI Taiwan Capped ETF", token: "0x1c690498150252222C275A5CEd69d3A6b1f52D5E" },
  SPCX: { name: "Space Exploration Technologies Corp.", token: "0x4a0E65A3EcceC6dBe60AE065F2e7bb85Fae35eEa" },
  ASML: { name: "ASML Holding NV", token: "0x47F93d52cBeC7C6D2CfC080e154002370a60dAEA" },
  BB: { name: "Blackberry", token: "0x48E39E56aCdbA37b09020C0b734A613C9a2f100A" },
  DELL: { name: "Dell", token: "0x941AE714EC6D8130c7B75d67160Ca08f1e7d11Dd" },
  IBM: { name: "IBM", token: "0x980dcf6766FA79f5Cf0c4AAdb3ab477ff15a9619" },
  AVGO: { name: "Broadcom", token: "0x156E175DD063a8cE274C50654eF40e0032b3fbcF" },
  NOW: { name: "ServiceNow", token: "0x0C3260aF4B8f13a69c4c2dFb84fD667890CDFa14" },
  NBIS: { name: "Nebius Group", token: "0x9D9c6684F596F66a64C030B93A886D51Fd4D7931" },
  WDC: { name: "Western Digital", token: "0xF52597345A8Edf418bc4071b4a35112472277D3e" },
  SMH: { name: "VanEck Semiconductor ETF", token: "0x072f979c2CAc8e1391B0162a87Fee094bF8744a0" },
  BE: { name: "Bloom Energy", token: "0x822CC93fFD030293E9842c30BBD678F530701867" },
  QCOM: { name: "Qualcomm", token: "0x0f17206447090e464C277571124dD2688E48AEA9" },
  AMAT: { name: "Applied Materials", token: "0x36046893810a7E7fCE501229d57dc3FC8c8716d0" },
  SKHY: { name: "SK hynix Inc. American Depositary Shares", token: "0x84CAb63bc87912E71ad199ff14A0bA45de68FeF8" },
  GEV: { name: "GE Vernova", token: "0x94B8AAE43A1cCc08Aa64B7D1F29b4D920aF4a0C9" },
  IREN: { name: "IREN Limited", token: "0xF0AB0c93bE6F41369d302e55db1A96b3c430212D" },
  NET: { name: "Cloudflare, Inc. Class A common stock", token: "0x116F00968269B7bfbaD4109cE591d6E74c0601d4" },
  CRWD: { name: "CrowdStrike Holdings", token: "0xea72Ecca2d0f6bFA1394DBBCff85b52CD4233931" },
  RDDT: { name: "Reddit", token: "0x05b37Fb53A299a1b874A619e1c4C404D52C36F4C" },
  AAOI: { name: "Applied Optoelectronics", token: "0x521Cf887E6531c6F667b5BC4D896E5d9bfE8EB2E" },
  MRNA: { name: "Moderna", token: "0x43B07D15cE533bEc5476d70C22a78a1B2B662155" },
  BMNR: { name: "BitMine Immersion Technologies", token: "0x9a7842EDed60b0FE1e03eEc342C82A397c821eD0" },
  LRCX: { name: "Lam Research Corp", token: "0x57b0030166DB0C31690d1A5aA167e2e26e2C29a4" },
  UMC: { name: "United Microelectronics", token: "0x0E6e67Ba88e7b5d9B67636A215c76779B948dE79" },
  GLW: { name: "Corning", token: "0x7c04E6A3368F2A1DE3874f0e80d2e0A1a9915da6" },
  TTWO: { name: "Take-Two Interactive Software", token: "0x5e81213613b6B86EaB4c6c50d718d34359459786" },
  ANT: { name: "Anthropic, PBC", token: "0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373" },
  PANW: { name: "Palo Alto Networks", token: "0xB039597eD45CBa7B6E2fb9E8BE51802969CEe5Be" },
  SNOW: { name: "Snowflake", token: "0xBa0CAB75495255d0cB58E22B648bFED4ECD1F47E" },
  SMCI: { name: "Super Micro Computer", token: "0xc01aA1fECeC0605b13bc84874ff7256C0f5F562a" },
  RBLX: { name: "Roblox", token: "0xF0C4BF4C582cb3836e98394b1d4e7B7281101bE8" },
  WULF: { name: "TeraWulf", token: "0x348Be1A8663f15edDe5CDf8A96BB69078f7aB6Fd" },
  COHR: { name: "Coherent", token: "0x92F9F459F1a9a5AD266b182BE7Bffd1C6c666894" },
  APP: { name: "AppLovin", token: "0xA249BAF1063Af884807C1E1400AEf7784836917E" },
  SPY: { name: "SPDR S&P 500 ETF Trust", token: "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C" },
  QQQ: { name: "Invesco QQQ", token: "0xD5f3879160bc7c32ebb4dC785F8a4F505888de68" },
};

/** Index perps on Hyperliquid -> the ETF token that follows the same kind of index. */
export const INDEX_PROXY = { SP500: "SPY", XYZ100: "QQQ" };

/** "xyz:NVDA" -> "NVDA" when Sibilla supports it, else null. */
export function stockOf(perp) {
  const m = /^xyz:([A-Z0-9]+)$/.exec(String(perp || ""));
  if (!m) return null;
  const s = m[1];
  if (s === "SPY" || s === "QQQ") return null; // tokens only; their index perps are in INDEX_PROXY
  return Object.hasOwn(STOCK_TOKENS, s) || Object.hasOwn(INDEX_PROXY, s) ? s : null;
}

/** What the website needs to read a wallet's stock tokens. */
export function stockList() {
  return Object.entries(STOCK_TOKENS).map(([symbol, t]) => ({
    symbol,
    name: t.name,
    token: t.token,
    underlying: Object.keys(INDEX_PROXY).find((k) => INDEX_PROXY[k] === symbol) || symbol,
  }));
}
