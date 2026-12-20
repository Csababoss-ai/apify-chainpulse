// ChainPulse handlers: live crypto, DeFi, token security, wallet intelligence.
// Only free, unauthenticated public APIs and public JSON-RPCs. 8s timeout per upstream call.

export const UPSTREAM_TIMEOUT_MS = 8000;
const DEFAULT_EVM = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC on Base

export class InputError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// ---------------- utils ----------------
const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
const flag = v => (v === undefined || v === null || v === "" ? null : String(v) === "1");
const pct = v => { const n = num(v); return n === null ? null : round(n * 100, 4); };
const lc = s => String(s || "").toLowerCase();
const isEvm = a => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.trim());
const isSol = a => typeof a === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.trim());
const clampInt = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
};
const asBool = v => v === true || v === "true" || v === 1 || v === "1";

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: opts.method || "GET",
      headers: { accept: "application/json", "user-agent": "ChainPulse-x402/1.0", ...(opts.headers || {}) },
      body: opts.body,
      signal: ctrl.signal,
    });
    if (res.status === 429 && !opts.retried) {
      clearTimeout(timer);
      await new Promise(r => setTimeout(r, 1200));
      return fetchJson(url, { ...opts, retried: true });
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// small TTL cache (helps the ~10MB DeFiLlama yields payload on warm instances)
const cache = new Map();
async function cached(key, ttlMs, loader) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  const val = await loader();
  cache.set(key, { val, exp: Date.now() + ttlMs });
  return val;
}

// ---------------- chains ----------------
const CHAIN_ALIASES = {
  base: "base", "8453": "base", "eip155:8453": "base",
  ethereum: "ethereum", eth: "ethereum", mainnet: "ethereum", "1": "ethereum",
  arbitrum: "arbitrum", arb: "arbitrum", "arbitrum one": "arbitrum", "42161": "arbitrum",
  solana: "solana", sol: "solana",
  bsc: "bsc", bnb: "bsc", "binance-smart-chain": "bsc", "56": "bsc",
  polygon: "polygon", matic: "polygon", "137": "polygon",
};
export function normChain(v, def = "base") {
  if (v === undefined || v === null || v === "") return def;
  return CHAIN_ALIASES[lc(v).trim()] || null;
}
const GOPLUS_ID = { ethereum: "1", bsc: "56", polygon: "137", base: "8453", arbitrum: "42161", solana: "solana" };
const GT_NET = { base: "base", ethereum: "eth", arbitrum: "arbitrum", solana: "solana", bsc: "bsc", polygon: "polygon_pos" };

const RPCS = {
  base: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.llamarpc.com"],
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com", "https://cloudflare-eth.com"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  bsc: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
  polygon: ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"],
};
const USDC = {
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  ethereum: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  arbitrum: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
};
const NATIVE_PRICE_ID = { base: "coingecko:ethereum", ethereum: "coingecko:ethereum", arbitrum: "coingecko:ethereum" };

async function rpc(chain, method, params = []) {
  const urls = RPCS[chain] || [];
  let lastErr;
  for (const url of urls) {
    try {
      const j = await fetchJson(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (j.error) throw new Error(j.error.message || "rpc error");
      return j.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error("RPC unavailable for " + chain + (lastErr ? ": " + lastErr.message : ""));
}
const hexToBig = h => (typeof h === "string" && h.startsWith("0x") && h.length > 2 ? BigInt(h) : null);
const units = (big, dec) => (big === null ? null : Number(big) / 10 ** dec + Number(big % 10n ** BigInt(dec)) / 10 ** dec * 0);
function fromUnits(big, dec) {
  if (big === null) return null;
  const neg = big < 0n;
  const b = neg ? -big : big;
  const s = b.toString().padStart(dec + 1, "0");
  const whole = s.slice(0, s.length - dec);
  const frac = s.slice(s.length - dec);
  return Number((neg ? "-" : "") + whole + "." + frac);
}

// ---------------- DexScreener ----------------
async function dexByAddress(address) {
  const j = await fetchJson("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(address));
  return Array.isArray(j.pairs) ? j.pairs : [];
}
async function dexSearch(q) {
  const j = await fetchJson("https://api.dexscreener.com/latest/dex/search?q=" + encodeURIComponent(q));
  return Array.isArray(j.pairs) ? j.pairs : [];
}

// Pick the token a pair refers to (prefer base side)
function pairTokenFor(pair, address, symbol) {
  if (address) {
    if (lc(pair.baseToken?.address) === lc(address)) return pair.baseToken;
    if (lc(pair.quoteToken?.address) === lc(address)) return pair.quoteToken;
    return null;
  }
  if (symbol) {
    if (lc(pair.baseToken?.symbol) === lc(symbol)) return pair.baseToken;
    if (lc(pair.quoteToken?.symbol) === lc(symbol)) return pair.quoteToken;
    return null;
  }
  return pair.baseToken;
}

function summarizePairs(pairs, token, address) {
  const liq = p => num(p.liquidity?.usd) || 0;
  const sorted = [...pairs].sort((a, b) => liq(b) - liq(a));
  // Price reference: most liquid pair where the token is the base token
  const baseSide = sorted.filter(p => !address || lc(p.baseToken?.address) === lc(address));
  let ref = baseSide[0] || null;
  let refPriceOverride = null;
  if (!ref && sorted.length && address) {
    const q = sorted.find(p => lc(p.quoteToken?.address) === lc(address) && num(p.priceUsd) !== null && num(p.priceNative) > 0);
    if (q) { ref = q; refPriceOverride = num(q.priceUsd) / num(q.priceNative); }
  }
  const buys = sorted.reduce((s, p) => s + (num(p.txns?.h24?.buys) || 0), 0);
  const sells = sorted.reduce((s, p) => s + (num(p.txns?.h24?.sells) || 0), 0);
  const quotePrice = p => {
    // token is quote side: derive USD price from priceNative ratio is unreliable; skip
    return null;
  };
  return {
    ref,
    refPriceOverride,
    totalLiquidityUsd: round(sorted.reduce((s, p) => s + liq(p), 0)),
    totalVolume24hUsd: round(sorted.reduce((s, p) => s + (num(p.volume?.h24) || 0), 0)),
    buys24h: buys,
    sells24h: sells,
    buySellRatio24h: sells > 0 ? round(buys / sells, 3) : buys > 0 ? null : null,
    topPairs: sorted.slice(0, 5).map(p => ({
      dex: p.dexId,
      tokenSide: address ? (lc(p.baseToken?.address) === lc(address) ? "base" : "quote") : "base",
      tokenPriceUsd: (() => {
        if (address && lc(p.quoteToken?.address) === lc(address)) {
          const pn = num(p.priceNative), pu = num(p.priceUsd);
          return pn && pu !== null ? round(pu / pn, 8) : null;
        }
        return num(p.priceUsd);
      })(),
      pairAddress: p.pairAddress,
      pair: (p.baseToken?.symbol || "?") + "/" + (p.quoteToken?.symbol || "?"),
      labels: p.labels || [],
      priceUsd: num(p.priceUsd),
      liquidityUsd: num(p.liquidity?.usd),
      volume24hUsd: num(p.volume?.h24),
      priceChange24hPct: num(p.priceChange?.h24),
      txns24h: p.txns?.h24 || null,
      pairCreatedAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
      url: p.url,
    })),
    pairCount: sorted.length,
    quotePrice,
  };
}

// Resolve a token: returns { address, chain, symbolHint }
async function resolveToken({ address, symbol, chain }, { allowSolana = true } = {}) {
  let addr = typeof address === "string" ? address.trim() : "";
  const sym = typeof symbol === "string" ? symbol.trim().replace(/^\$/, "") : "";
  if (addr && !isEvm(addr) && !(allowSolana && chain === "solana" && isSol(addr)) && !(allowSolana && !addr.startsWith("0x") && isSol(addr))) {
    // maybe the "address" is actually a symbol
    if (!addr.startsWith("0x") && /^[A-Za-z0-9.$]{1,15}$/.test(addr) && !sym) {
      return resolveToken({ symbol: addr, chain }, { allowSolana });
    }
    throw new InputError("Invalid token address: " + addr);
  }
  if (addr && !addr.startsWith("0x") && chain !== "solana") chain = "solana";
  if (addr) return { address: addr, chain, resolvedBy: "address" };
  if (sym) {
    // 1) GeckoTerminal pool search scoped to the requested network (reliable per-chain symbol lookup)
    const net = GT_NET[chain];
    if (net) {
      try {
        const j = await cached("gts:" + net + ":" + lc(sym), 5 * 60 * 1000, () => fetchJson("https://api.geckoterminal.com/api/v2/search/pools?network=" + net + "&query=" + encodeURIComponent(sym)));
        const cands = [];
        for (const p of j.data || []) {
          const parts = String(p.attributes?.name || "").split(" / ");
          const bSym = (parts[0] || "").trim();
          const qSym = (parts[1] || "").trim().split(" ")[0];
          const res = num(p.attributes?.reserve_in_usd) || 0;
          const bid = p.relationships?.base_token?.data?.id || "";
          const qid = p.relationships?.quote_token?.data?.id || "";
          if (lc(bSym) === lc(sym) && bid) cands.push({ id: bid, res });
          else if (lc(qSym) === lc(sym) && qid) cands.push({ id: qid, res });
        }
        cands.sort((x, y) => y.res - x.res);
        if (cands[0]) {
          const addr = cands[0].id.slice(cands[0].id.indexOf("_") + 1);
          return { address: addr, chain, resolvedBy: "symbol" };
        }
      } catch { /* fall through to DexScreener */ }
    }
    // 2) DexScreener search fallback
    let pairs = [];
    try { pairs = await dexSearch(sym); } catch { pairs = []; }
    const bySym = pairs.filter(p => lc(p.baseToken?.symbol) === lc(sym));
    const onChain = bySym.filter(p => p.chainId === chain);
    // Prefer the requested chain; only fall back to other chains if it has no listing there.
    const pool = onChain.length ? onChain : bySym;
    pool.sort((a, b) => (num(b.liquidity?.usd) || 0) - (num(a.liquidity?.usd) || 0));
    if (pool[0]) return { address: pool[0].baseToken.address, chain: onChain.length ? chain : pool[0].chainId, resolvedBy: "symbol" };
    throw new InputError("Could not resolve symbol '" + sym + "' to a token address", 404);
  }
  return { address: DEFAULT_EVM, chain: chain === "solana" ? "base" : chain, resolvedBy: "default" };
}

// ---------------- GoPlus ----------------
async function goplus(chain, address) {
  const id = GOPLUS_ID[chain];
  if (!id) return { data: null, error: "unsupported chain" };
  const url = chain === "solana"
    ? "https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=" + encodeURIComponent(address)
    : "https://api.gopluslabs.io/api/v1/token_security/" + id + "?contract_addresses=" + encodeURIComponent(address);
  try {
    const j = await fetchJson(url);
    const result = j.result || {};
    const key = Object.keys(result).find(k => lc(k) === lc(address)) || Object.keys(result)[0];
    return { data: key ? result[key] : null, error: key ? null : (j.message && j.code !== 1 ? j.message : "no security data") };
  } catch (e) {
    return { data: null, error: e.message };
  }
}

function analyzeSecurity(gp, liquidityUsd) {
  const redFlags = [];
  const notes = [];
  let score = 100;
  const out = {
    honeypot: null, buyTaxPct: null, sellTaxPct: null, transferTaxPct: null, isMintable: null, isProxy: null,
    isOpenSource: null, canTakeBackOwnership: null, hiddenOwner: null, ownerPercent: null, creatorPercent: null,
    top10HolderPercent: null, holderCount: null, transferPausable: null, isBlacklisted: null, slippageModifiable: null,
    selfDestruct: null, cannotBuy: null, ownerAddress: null, trustList: null,
  };
  if (!gp) {
    return { fields: out, safetyScore: null, riskLevel: "unknown", redFlags: ["Security data unavailable from GoPlus for this token/chain"], notes };
  }
  out.honeypot = flag(gp.is_honeypot);
  out.buyTaxPct = pct(gp.buy_tax);
  out.sellTaxPct = pct(gp.sell_tax);
  out.transferTaxPct = pct(gp.transfer_tax);
  out.isMintable = flag(gp.is_mintable);
  out.isProxy = flag(gp.is_proxy);
  out.isOpenSource = flag(gp.is_open_source);
  out.canTakeBackOwnership = flag(gp.can_take_back_ownership);
  out.hiddenOwner = flag(gp.hidden_owner);
  out.ownerPercent = pct(gp.owner_percent);
  out.creatorPercent = pct(gp.creator_percent);
  out.holderCount = num(gp.holder_count);
  out.transferPausable = flag(gp.transfer_pausable);
  out.isBlacklisted = flag(gp.is_blacklisted);
  out.slippageModifiable = flag(gp.slippage_modifiable);
  out.selfDestruct = flag(gp.selfdestruct);
  out.cannotBuy = flag(gp.cannot_buy);
  out.ownerAddress = gp.owner_address || null;
  out.trustList = flag(gp.trust_list);
  if (Array.isArray(gp.holders) && gp.holders.length) {
    out.top10HolderPercent = round(gp.holders.slice(0, 10).reduce((s, h) => s + (num(h.percent) || 0), 0) * 100, 2);
    out.topHolders = gp.holders.slice(0, 10).map(h => ({ address: h.address, percent: pct(h.percent), isContract: flag(h.is_contract), isLocked: flag(h.is_locked), tag: h.tag || null }));
  }
  if (Array.isArray(gp.lp_holders) && gp.lp_holders.length) {
    out.lpLockedPercent = round(gp.lp_holders.filter(h => flag(h.is_locked) || lc(h.tag).includes("lock") || /^0x0{38}(dead|0000)$/.test(lc(h.address))).reduce((s, h) => s + (num(h.percent) || 0), 0) * 100, 2);
  }

  const penalize = (cond, pts, msg) => { if (cond) { score -= pts; redFlags.push(msg); } };
  penalize(out.honeypot === true, 70, "Flagged as a honeypot: tokens may not be sellable");
  penalize(out.cannotBuy === true, 30, "Buying is restricted (cannot_buy)");
  for (const [label, v] of [["Buy", out.buyTaxPct], ["Sell", out.sellTaxPct], ["Transfer", out.transferTaxPct]]) {
    if (v !== null && v >= 10) penalize(true, 25, label + " tax is very high (" + v + "%)");
    else if (v !== null && v >= 5) penalize(true, 12, label + " tax is elevated (" + v + "%)");
  }
  penalize(out.isOpenSource === false, 25, "Contract source code is not verified/open source");
  penalize(out.isMintable === true, 15, "Owner can mint new tokens (dilution risk)");
  penalize(out.canTakeBackOwnership === true, 15, "Ownership can be reclaimed after renouncing");
  penalize(out.hiddenOwner === true, 15, "Hidden owner detected");
  penalize(out.transferPausable === true, 15, "Transfers can be paused by the owner");
  penalize(out.selfDestruct === true, 15, "Contract can self-destruct");
  penalize(out.isBlacklisted === true, 10, "Contract has a blacklist function");
  penalize(out.slippageModifiable === true, 10, "Trading tax/slippage can be modified by the owner");
  if (out.ownerPercent !== null && out.ownerPercent > 20) penalize(true, 10, "Owner holds " + out.ownerPercent + "% of supply");
  if (out.top10HolderPercent !== null && out.top10HolderPercent > 50) {
    const burn = /^0x0{36,38}(dead|0{2,4})$/;
    penalize(true, out.top10HolderPercent > 80 ? 15 : 8, "Top 10 holders control " + out.top10HolderPercent + "% of supply (concentration risk)");
    void burn;
  }
  if (liquidityUsd !== null && liquidityUsd !== undefined) {
    if (liquidityUsd < 10000) penalize(true, 15, "Very low DEX liquidity ($" + Math.round(liquidityUsd) + ")");
    else if (liquidityUsd < 50000) penalize(true, 7, "Low DEX liquidity ($" + Math.round(liquidityUsd) + ")");
  }
  if (out.lpLockedPercent !== undefined && out.lpLockedPercent < 50 && liquidityUsd !== null) notes.push("Only " + out.lpLockedPercent + "% of LP appears locked/burned (may be normal for concentrated-liquidity DEXs)");
  if (out.isProxy === true) notes.push("Contract is a proxy (upgradeable logic possible)");
  if (out.trustList === true) { notes.push("Token is on GoPlus trust list"); score = Math.max(score, 85); }
  if (out.honeypot === true) score = Math.min(score, 10);
  score = Math.max(0, Math.min(100, Math.round(score)));
  let riskLevel = score >= 80 ? "low" : score >= 60 ? "medium" : score >= 35 ? "high" : "critical";
  if (out.honeypot === true) riskLevel = "critical";
  return { fields: out, safetyScore: score, riskLevel, redFlags, notes };
}

// ---------------- GeckoTerminal ----------------
async function gtTokenPools(chain, address) {
  const net = GT_NET[chain];
  if (!net) return null;
  try {
    const j = await fetchJson("https://api.geckoterminal.com/api/v2/networks/" + net + "/tokens/" + encodeURIComponent(address) + "/pools?page=1");
    return Array.isArray(j.data) ? j.data : [];
  } catch {
    return null;
  }
}

// ---------------- 1. token snapshot ----------------
export async function tokenSnapshot(body = {}) {
  const t0 = Date.now();
  const chain = normChain(body.chain, "base");
  if (!chain) throw new InputError("Unsupported chain: " + body.chain);
  const warnings = [];
  const tok = await resolveToken({ address: body.address, symbol: body.symbol, chain });
  let pairs = [];
  try { pairs = await dexByAddress(tok.address); } catch (e) { warnings.push("DexScreener unavailable: " + e.message); }
  const onChain = pairs.filter(p => p.chainId === tok.chain);
  const used = onChain.length ? onChain : pairs;
  if (pairs.length && !onChain.length) warnings.push("No pairs on '" + tok.chain + "'; showing pairs from " + [...new Set(pairs.map(p => p.chainId))].join(", "));
  const s = summarizePairs(used, null, tok.address);
  const ref = s.ref;
  const meta = used.map(p => pairTokenFor(p, tok.address)).find(Boolean) || null;
  const pc = ref?.priceChange || {};
  return {
    token: {
      name: meta?.name || null,
      symbol: meta?.symbol || body.symbol || null,
      address: tok.address,
      chain: used[0]?.chainId || tok.chain,
      resolvedBy: tok.resolvedBy,
    },
    found: used.length > 0,
    priceUsd: ref ? (s.refPriceOverride !== null ? round(s.refPriceOverride, 8) : num(ref.priceUsd)) : null,
    priceNative: ref && s.refPriceOverride === null ? num(ref.priceNative) : null,
    priceChangePct: { m5: num(pc.m5), h1: num(pc.h1), h6: num(pc.h6), h24: num(pc.h24) },
    totalLiquidityUsd: used.length ? s.totalLiquidityUsd : null,
    volumeUsd: {
      h24: used.length ? s.totalVolume24hUsd : null,
      h6: used.length ? round(used.reduce((a, p) => a + (num(p.volume?.h6) || 0), 0)) : null,
      h1: used.length ? round(used.reduce((a, p) => a + (num(p.volume?.h1) || 0), 0)) : null,
    },
    fdv: ref ? num(ref.fdv) : null,
    marketCap: ref ? num(ref.marketCap) : null,
    txns24h: { buys: s.buys24h, sells: s.sells24h },
    buySellRatio24h: s.sells24h > 0 ? round(s.buys24h / s.sells24h, 3) : null,
    buyPressure24hPct: s.buys24h + s.sells24h > 0 ? round((s.buys24h / (s.buys24h + s.sells24h)) * 100, 2) : null,
    pairCount: s.pairCount,
    topPairs: s.topPairs,
    sources: ["dexscreener"],
    warnings,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 2. defi yields ----------------
const LLAMA_CHAIN = { base: "Base", ethereum: "Ethereum", arbitrum: "Arbitrum", solana: "Solana", bsc: "BSC", polygon: "Polygon", optimism: "Optimism", avalanche: "Avalanche" };

export async function defiYields(body = {}) {
  const t0 = Date.now();
  const chainRaw = body.chain;
  const chain = chainRaw ? normChain(chainRaw, null) : null;
  const llamaChain = chain ? LLAMA_CHAIN[chain] : (typeof chainRaw === "string" && chainRaw.trim() ? chainRaw.trim() : null);
  const sym = typeof body.symbol === "string" ? body.symbol.trim().replace(/^\$/, "").toUpperCase() : "";
  const stableOnly = asBool(body.stablecoinOnly);
  const minTvl = Number.isFinite(Number(body.minTvlUsd)) && body.minTvlUsd !== null && body.minTvlUsd !== "" ? Math.max(0, Number(body.minTvlUsd)) : 100000;
  const limit = clampInt(body.limit, 10, 1, 25);
  const warnings = [];
  let pools = [];
  try {
    const j = await cached("yields", 10 * 60 * 1000, () => fetchJson("https://yields.llama.fi/pools"));
    pools = Array.isArray(j.data) ? j.data : [];
  } catch (e) {
    warnings.push("DeFiLlama yields unavailable: " + e.message);
  }
  const symMatch = p => {
    if (!sym) return true;
    const ps = String(p.symbol || "").toUpperCase();
    return ps === sym || ps.split(/[-/ ]/).includes(sym);
  };
  let filtered = pools.filter(p =>
    (!llamaChain || lc(p.chain) === lc(llamaChain)) &&
    symMatch(p) &&
    (!stableOnly || p.stablecoin === true) &&
    (num(p.tvlUsd) || 0) >= minTvl &&
    p.outlier !== true &&
    num(p.apy) !== null && num(p.apy) < 1000
  );
  // risk-adjusted APY: penalize volatility (sigma), IL risk, and reward-heavy yield
  const scored = filtered.map(p => {
    const apy = num(p.apy) || 0;
    const sigma = num(p.sigma) || 0;
    const rewardShare = apy > 0 ? Math.max(0, (num(p.apyReward) || 0) / apy) : 0;
    let adj = apy / (1 + sigma / 5);
    if (p.ilRisk === "yes") adj *= 0.8;
    adj *= 1 - 0.3 * Math.min(1, rewardShare);
    if (p.predictions?.predictedClass === "Down") adj *= 0.9;
    return { p, adj };
  }).sort((a, b) => b.adj - a.adj);
  return {
    query: { chain: llamaChain, symbol: sym || null, stablecoinOnly: stableOnly, minTvlUsd: minTvl, limit },
    totalMatching: filtered.length,
    sortedBy: "riskAdjustedApy (APY penalized for volatility sigma, IL risk, reward-dependence)",
    pools: scored.slice(0, limit).map(({ p, adj }) => ({
      poolId: p.pool,
      protocol: p.project,
      chain: p.chain,
      symbol: p.symbol,
      tvlUsd: round(num(p.tvlUsd)),
      apyBase: round(num(p.apyBase), 4),
      apyReward: round(num(p.apyReward), 4),
      apyTotal: round(num(p.apy), 4),
      apyMean30d: round(num(p.apyMean30d), 4),
      riskAdjustedApy: round(adj, 4),
      stablecoin: p.stablecoin === true,
      ilRisk: p.ilRisk || null,
      exposure: p.exposure || null,
      sigma: round(num(p.sigma), 4),
      predictedClass: p.predictions?.predictedClass || null,
      poolMeta: p.poolMeta || null,
    })),
    sources: ["defillama-yields"],
    warnings,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 3. token security ----------------
async function securityCore(chain, address) {
  const [gp, pairs] = await Promise.all([
    goplus(chain, address),
    dexByAddress(address).catch(() => null),
  ]);
  let liquidityUsd = null;
  let market = null;
  if (pairs) {
    const onChain = pairs.filter(p => p.chainId === chain);
    const used = onChain.length ? onChain : pairs;
    const s = summarizePairs(used, null, address);
    liquidityUsd = used.length ? s.totalLiquidityUsd : 0;
    const meta = used.map(p => pairTokenFor(p, address)).find(Boolean) || null;
    market = {
      name: meta?.name || null, symbol: meta?.symbol || null,
      priceUsd: s.ref ? (s.refPriceOverride !== null ? round(s.refPriceOverride, 8) : num(s.ref.priceUsd)) : null,
      liquidityUsd, volume24hUsd: used.length ? s.totalVolume24hUsd : 0,
      pairCount: used.length, topPair: s.topPairs[0] || null,
    };
  }
  const a = analyzeSecurity(gp.data, liquidityUsd);
  return { gp, a, liquidityUsd, market };
}

export async function tokenSecurity(body = {}) {
  const t0 = Date.now();
  const chain = normChain(body.chain, "base");
  if (!chain || !["base", "ethereum", "arbitrum", "bsc", "polygon"].includes(chain)) throw new InputError("Unsupported chain for security scan: " + body.chain + " (use base, ethereum, arbitrum, bsc, polygon)");
  const tok = await resolveToken({ address: body.address, symbol: body.symbol, chain }, { allowSolana: false });
  if (!isEvm(tok.address)) throw new InputError("Invalid EVM token address");
  const { gp, a, liquidityUsd, market } = await securityCore(chain, tok.address);
  const warnings = [];
  if (gp.error) warnings.push("GoPlus: " + gp.error);
  if (!market) warnings.push("DexScreener liquidity context unavailable");
  return {
    token: {
      name: gp.data?.token_name || market?.name || null,
      symbol: gp.data?.token_symbol || market?.symbol || null,
      address: tok.address,
      chain,
      chainId: Number(GOPLUS_ID[chain]),
      resolvedBy: tok.resolvedBy,
    },
    ...a.fields,
    liquidityUsd,
    market,
    safetyScore: a.safetyScore,
    riskLevel: a.riskLevel,
    redFlags: a.redFlags,
    notes: a.notes,
    sources: ["goplus", "dexscreener"],
    warnings,
    disclaimer: "Automated heuristics from public data; not financial advice.",
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 4. wallet profile ----------------
export async function walletProfile(body = {}) {
  const t0 = Date.now();
  let address = typeof body.address === "string" && body.address.trim() ? body.address.trim() : (typeof body.wallet === "string" ? body.wallet.trim() : "");
  const warnings = [];
  if (!address) { address = DEFAULT_EVM; warnings.push("No address supplied; defaulted to Base USDC contract"); }
  if (!isEvm(address)) throw new InputError("Invalid EVM address: " + address);
  let chains = body.chains;
  if (typeof chains === "string") chains = chains.split(",").map(s => s.trim()).filter(Boolean);
  if (!Array.isArray(chains) || !chains.length) chains = body.chain ? [body.chain] : ["base", "ethereum", "arbitrum"];
  const norm = [...new Set(chains.map(c => normChain(c, null)).filter(c => c && RPCS[c] && USDC[c]))];
  if (!norm.length) throw new InputError("No supported chains requested (use base, ethereum, arbitrum)");

  const priceP = cached("ethprice", 60 * 1000, () => fetchJson("https://coins.llama.fi/prices/current/coingecko:ethereum")).catch(() => null);
  const gasP = rpc("base", "eth_gasPrice").catch(() => null);

  const perChain = await Promise.all(norm.map(async chain => {
    const usdc = USDC[chain];
    const balData = "0x70a08231" + address.slice(2).toLowerCase().padStart(64, "0");
    const [code, nonce, bal, usdcBal] = await Promise.allSettled([
      rpc(chain, "eth_getCode", [address, "latest"]),
      rpc(chain, "eth_getTransactionCount", [address, "latest"]),
      rpc(chain, "eth_getBalance", [address, "latest"]),
      usdc ? rpc(chain, "eth_call", [{ to: usdc, data: balData }, "latest"]) : Promise.resolve(null),
    ]);
    const errs = [code, nonce, bal].filter(r => r.status === "rejected").map(r => r.reason?.message);
    return {
      chain,
      ok: errs.length === 0,
      isContract: code.status === "fulfilled" ? (typeof code.value === "string" && code.value !== "0x" && code.value.length > 2 && !code.value.toLowerCase().startsWith("0xef0100")) : null,
      eip7702Delegated: code.status === "fulfilled" && typeof code.value === "string" ? code.value.toLowerCase().startsWith("0xef0100") : null,
      txCount: nonce.status === "fulfilled" ? Number(hexToBig(nonce.value) ?? 0n) : null,
      nativeBalanceEth: bal.status === "fulfilled" ? round(fromUnits(hexToBig(bal.value), 18), 8) : null,
      usdcBalance: usdcBal.status === "fulfilled" && usdcBal.value ? round(fromUnits(hexToBig(usdcBal.value), 6), 6) : (usdc ? null : null),
      error: errs.length ? errs[0] : undefined,
    };
  }));
  const priceJ = await priceP;
  const ethUsd = num(priceJ?.coins?.["coingecko:ethereum"]?.price);
  if (ethUsd === null) warnings.push("ETH price unavailable; USD estimates omitted");
  let totalUsd = 0;
  let totalTx = 0;
  for (const c of perChain) {
    const nativeUsd = ethUsd !== null && c.nativeBalanceEth !== null ? c.nativeBalanceEth * ethUsd : null;
    const usdcUsd = c.usdcBalance; // USDC ~ $1
    c.nativeUsd = round(nativeUsd);
    c.totalUsdEstimate = nativeUsd === null && usdcUsd === null ? null : round((nativeUsd || 0) + (usdcUsd || 0));
    if (c.totalUsdEstimate) totalUsd += c.totalUsdEstimate;
    totalTx += c.txCount || 0;
    if (!c.ok) warnings.push(c.chain + " RPC error: " + c.error);
  }
  const activityTier = totalTx === 0 ? "inactive" : totalTx < 25 ? "light" : totalTx < 500 ? "active" : "power";
  const gas = await gasP;
  const gasWei = hexToBig(gas);
  return {
    address,
    chains: perChain,
    totalTxCount: totalTx,
    totalUsd: round(totalUsd),
    valuationNote: "totalUsdEstimate covers native ETH + canonical USDC only",
    ethPriceUsd: ethUsd,
    activityTier,
    isContractAnywhere: perChain.some(c => c.isContract === true),
    baseGasPriceGwei: gasWei !== null ? round(Number(gasWei) / 1e9, 6) : null,
    sources: ["public-json-rpc", "defillama-coins"],
    warnings,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 5. trending ----------------
export async function baseTrending(body = {}) {
  const t0 = Date.now();
  const chain = normChain(body.chain, "base");
  if (!chain || !GT_NET[chain]) throw new InputError("Unsupported chain: " + body.chain);
  const limit = clampInt(body.limit, 10, 1, 20);
  const warnings = [];
  let data = [];
  let source = "geckoterminal";
  try {
    const j = await cached("trend:" + chain, 60 * 1000, () => fetchJson("https://api.geckoterminal.com/api/v2/networks/" + GT_NET[chain] + "/trending_pools?page=1"));
    data = Array.isArray(j.data) ? j.data : [];
  } catch (e) {
    warnings.push("GeckoTerminal unavailable: " + e.message);
  }
  let pools = data.slice(0, limit).map((d, i) => {
    const a = d.attributes || {};
    const reserve = num(a.reserve_in_usd);
    const tx = a.transactions?.h24 || {};
    const flags = [];
    if (reserve !== null && reserve < 50000) flags.push("low_liquidity");
    if (reserve !== null && reserve < 10000) flags.push("very_low_liquidity");
    const buys = num(tx.buys) || 0, sells = num(tx.sells) || 0;
    if (buys + sells > 50 && sells > buys * 2) flags.push("heavy_sell_pressure");
    const created = a.pool_created_at ? Date.parse(a.pool_created_at) : null;
    if (created && Date.now() - created < 48 * 3600 * 1000) flags.push("new_pool_under_48h");
    return {
      rank: i + 1,
      poolName: a.name || null,
      poolAddress: a.address || null,
      dex: d.relationships?.dex?.data?.id || null,
      baseTokenAddress: (d.relationships?.base_token?.data?.id || "").split("_").slice(1).join("_") || null,
      priceUsd: num(a.base_token_price_usd),
      priceChangePct: { h1: num(a.price_change_percentage?.h1), h24: num(a.price_change_percentage?.h24) },
      volume24hUsd: round(num(a.volume_usd?.h24)),
      liquidityUsd: round(reserve),
      txns24h: { buys, sells, buyers: num(tx.buyers), sellers: num(tx.sellers) },
      fdvUsd: round(num(a.fdv_usd)),
      marketCapUsd: round(num(a.market_cap_usd)),
      poolCreatedAt: a.pool_created_at || null,
      warningFlags: flags,
    };
  });
  if (!pools.length) {
    // fallback: DexScreener pairs for the chain's main wrapped-native token, ranked by 24h volume
    try {
      const anchor = { base: "0x4200000000000000000000000000000000000006", ethereum: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", arbitrum: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", solana: "So11111111111111111111111111111111111111112" }[chain];
      const pairs = (await dexByAddress(anchor)).filter(p => p.chainId === chain)
        .sort((x, y) => (num(y.volume?.h24) || 0) - (num(x.volume?.h24) || 0)).slice(0, limit);
      pools = pairs.map((p, i) => {
        const liq = num(p.liquidity?.usd);
        const flags = ["fallback_source"];
        if (liq !== null && liq < 50000) flags.push("low_liquidity");
        return {
          rank: i + 1, poolName: p.baseToken?.symbol + " / " + p.quoteToken?.symbol, poolAddress: p.pairAddress, dex: p.dexId,
          baseTokenAddress: p.baseToken?.address || null, priceUsd: num(p.priceUsd),
          priceChangePct: { h1: num(p.priceChange?.h1), h24: num(p.priceChange?.h24) },
          volume24hUsd: round(num(p.volume?.h24)), liquidityUsd: round(liq),
          txns24h: { buys: num(p.txns?.h24?.buys), sells: num(p.txns?.h24?.sells), buyers: null, sellers: null },
          fdvUsd: num(p.fdv), marketCapUsd: num(p.marketCap), poolCreatedAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
          warningFlags: flags,
        };
      });
      if (pools.length) { source = "dexscreener"; warnings.push("Trending list approximated from top DEX pairs by 24h volume"); }
    } catch (e) {
      warnings.push("DexScreener fallback unavailable: " + e.message);
    }
  }
  if (!pools.length) {
    // last resort: DexScreener boosted tokens on this chain
    try {
      const b = await fetchJson("https://api.dexscreener.com/token-boosts/top/v1");
      const items = (Array.isArray(b) ? b : []).filter(x => x.chainId === chain).slice(0, limit);
      pools = items.map((x, i) => ({ rank: i + 1, poolName: null, baseTokenAddress: x.tokenAddress, description: x.description || null, warningFlags: ["fallback_source"] }));
      source = "dexscreener-boosts";
    } catch (e) {
      warnings.push("Fallback unavailable: " + e.message);
    }
  }
  return {
    chain,
    network: GT_NET[chain],
    count: pools.length,
    pools,
    sources: [source],
    warnings,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 6. due diligence ----------------
export async function tokenDueDiligence(body = {}) {
  const t0 = Date.now();
  const chain = normChain(body.chain, "base");
  if (!chain || !["base", "ethereum", "arbitrum"].includes(chain)) throw new InputError("Unsupported chain for due diligence: " + body.chain + " (use base, ethereum, arbitrum)");
  const tok = await resolveToken({ address: body.address ?? body.token, symbol: body.symbol, chain }, { allowSolana: false });
  const address = tok.address;
  if (!isEvm(address)) throw new InputError("Invalid EVM token address");
  const warnings = [];

  const [sec, gtPools, code, supplyHex, decHex, nameHex] = await Promise.all([
    securityCore(chain, address),
    gtTokenPools(chain, address),
    rpc(chain, "eth_getCode", [address, "latest"]).catch(e => { warnings.push("RPC eth_getCode: " + e.message); return null; }),
    rpc(chain, "eth_call", [{ to: address, data: "0x18160ddd" }, "latest"]).catch(() => null),
    rpc(chain, "eth_call", [{ to: address, data: "0x313ce567" }, "latest"]).catch(() => null),
    Promise.resolve(null),
  ]);
  void nameHex;
  const pairs = await dexByAddress(address).catch(() => null);
  const used = pairs ? (pairs.filter(p => p.chainId === chain).length ? pairs.filter(p => p.chainId === chain) : pairs) : [];
  const s = summarizePairs(used, null, address);
  const meta = used.map(p => pairTokenFor(p, address)).find(Boolean) || null;

  const bytecodeBytes = typeof code === "string" ? Math.max(0, (code.length - 2) / 2) : null;
  const isContract = typeof code === "string" ? code !== "0x" && code.length > 2 : null;
  const decimals = decHex && hexToBig(decHex) !== null ? Number(hexToBig(decHex)) : null;
  const supplyBig = hexToBig(supplyHex);
  const totalSupply = supplyBig !== null && decimals !== null ? fromUnits(supplyBig, decimals) : null;
  if (isContract === false) warnings.push("Address has no contract bytecode on " + chain);

  let gtSource = "geckoterminal";
  let gt = (gtPools || []).map(d => ({
    poolAddress: d.attributes?.address,
    name: d.attributes?.name,
    dex: d.relationships?.dex?.data?.id || null,
    liquidityUsd: round(num(d.attributes?.reserve_in_usd)),
    volume24hUsd: round(num(d.attributes?.volume_usd?.h24)),
    priceChange24hPct: num(d.attributes?.price_change_percentage?.h24),
    txns24h: d.attributes?.transactions?.h24 ? { buys: d.attributes.transactions.h24.buys, sells: d.attributes.transactions.h24.sells } : null,
    createdAt: d.attributes?.pool_created_at || null,
  })).sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0));
  if (!gt.length && used.length) {
    gtSource = "dexscreener";
    gt = [...used].sort((x, y) => (num(y.liquidity?.usd) || 0) - (num(x.liquidity?.usd) || 0)).map(p => ({
      poolAddress: p.pairAddress,
      name: (p.baseToken?.symbol || "?") + " / " + (p.quoteToken?.symbol || "?"),
      dex: p.dexId,
      liquidityUsd: round(num(p.liquidity?.usd)),
      volume24hUsd: round(num(p.volume?.h24)),
      priceChange24hPct: num(p.priceChange?.h24),
      txns24h: p.txns?.h24 ? { buys: p.txns.h24.buys, sells: p.txns.h24.sells } : null,
      createdAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
    }));
    if (gtPools === null) warnings.push("GeckoTerminal pool metrics unavailable; pool metrics derived from DexScreener");
  }
  if (sec.gp.error) warnings.push("GoPlus: " + sec.gp.error);

  const a = sec.a;
  const liquidityUsd = used.length ? s.totalLiquidityUsd : (gt.length ? round(gt.reduce((x, p) => x + (p.liquidityUsd || 0), 0)) : null);
  const vol24 = used.length ? s.totalVolume24hUsd : (gt.length ? round(gt.reduce((x, p) => x + (p.volume24hUsd || 0), 0)) : null);
  const strengths = [];
  const redFlags = [...a.redFlags];
  let score = a.safetyScore === null ? 50 : a.safetyScore;

  // liquidity & market structure adjustments
  if (liquidityUsd !== null) {
    if (liquidityUsd >= 1000000) { score += 5; strengths.push("Deep DEX liquidity ($" + Math.round(liquidityUsd).toLocaleString("en-US") + ")"); }
    else if (liquidityUsd >= 100000) strengths.push("Healthy DEX liquidity ($" + Math.round(liquidityUsd).toLocaleString("en-US") + ")");
    else if (liquidityUsd < 10000 && !redFlags.some(f => f.includes("liquidity"))) redFlags.push("Very low DEX liquidity");
  }
  if (vol24 !== null && liquidityUsd) {
    const turnover = vol24 / liquidityUsd;
    if (turnover > 20) { score -= 8; redFlags.push("24h volume is " + round(turnover, 1) + "x liquidity (possible wash trading)"); }
  }
  if (s.pairCount >= 3) strengths.push("Traded across " + s.pairCount + " DEX pairs");
  if (a.fields.isOpenSource === true) strengths.push("Contract source code is verified");
  if (a.fields.honeypot === false) strengths.push("Not flagged as a honeypot");
  if (a.fields.isMintable === false) strengths.push("Supply is not mintable by owner");
  if ((a.fields.buyTaxPct || 0) === 0 && (a.fields.sellTaxPct || 0) === 0 && a.fields.buyTaxPct !== null) strengths.push("No buy/sell tax detected");
  if ((a.fields.holderCount || 0) > 10000) strengths.push("Broad holder base (" + a.fields.holderCount.toLocaleString("en-US") + " holders)");
  if (a.fields.trustList === true) strengths.push("Listed on GoPlus trust list");
  if (isContract === true) strengths.push("Contract bytecode present on-chain (" + bytecodeBytes + " bytes)");
  if (isContract === false) { score -= 40; redFlags.push("No contract code at this address on " + chain); }
  const buys = s.buys24h, sells = s.sells24h;
  if (buys + sells >= 20) {
    if (buys > sells * 1.5) strengths.push("Buy pressure dominates 24h trades (" + buys + " buys vs " + sells + " sells)");
    if (sells > buys * 2) { score -= 5; redFlags.push("Sell pressure dominates 24h trades (" + sells + " sells vs " + buys + " buys)"); }
  }
  const oldest = used.map(p => p.pairCreatedAt).filter(Boolean).sort((x, y) => x - y)[0];
  const ageDays = oldest ? round((Date.now() - oldest) / 86400000, 1) : null;
  if (ageDays !== null && ageDays < 7) { score -= 5; redFlags.push("Token's oldest indexed pair is only " + ageDays + " days old"); }
  else if (ageDays !== null && ageDays > 180) strengths.push("Established trading history (" + Math.round(ageDays) + " days)");

  score = Math.max(0, Math.min(100, Math.round(score)));
  if (a.fields.honeypot === true) score = Math.min(score, 10);
  const verdict = score >= 75 && a.fields.honeypot !== true ? "pass" : score >= 50 ? "caution" : "high_risk";
  const name = sec.gp.data?.token_name || meta?.name || null;
  const symbol = sec.gp.data?.token_symbol || meta?.symbol || null;
  const executiveSummary = (name || "Token") + " (" + (symbol || "?") + ") on " + chain + ": overall score " + score + "/100, verdict '" + verdict + "'. " +
    "Safety score " + (a.safetyScore ?? "n/a") + " (" + a.riskLevel + " risk), DEX liquidity " + (liquidityUsd !== null ? "$" + Math.round(liquidityUsd).toLocaleString("en-US") : "unknown") +
    ", 24h volume " + (vol24 !== null ? "$" + Math.round(vol24).toLocaleString("en-US") : "unknown") + ". " +
    (redFlags.length ? redFlags.length + " red flag(s): " + redFlags.slice(0, 3).join("; ") + "." : "No red flags detected.") +
    " Automated analysis of public data; not financial advice.";

  return {
    report: "token-due-diligence",
    token: { name, symbol, address, chain, resolvedBy: tok.resolvedBy },
    overallScore: score,
    verdict,
    executiveSummary,
    strengths,
    redFlags,
    security: { ...a.fields, safetyScore: a.safetyScore, riskLevel: a.riskLevel, notes: a.notes },
    market: {
      priceUsd: s.ref ? (s.refPriceOverride !== null ? round(s.refPriceOverride, 8) : num(s.ref.priceUsd)) : null,
      priceChangePct: s.ref ? { h1: num(s.ref.priceChange?.h1), h24: num(s.ref.priceChange?.h24) } : null,
      totalLiquidityUsd: liquidityUsd,
      volume24hUsd: vol24,
      fdv: s.ref ? num(s.ref.fdv) : null,
      marketCap: s.ref ? num(s.ref.marketCap) : null,
      txns24h: { buys, sells },
      buySellRatio24h: sells > 0 ? round(buys / sells, 3) : null,
      pairCount: s.pairCount,
      oldestPairAgeDays: ageDays,
      topPairs: s.topPairs,
    },
    poolMetricsSource: gtSource,
    geckoTerminalPools: gt.slice(0, 5),
    onChain: { isContract, bytecodeBytes, decimals, totalSupply, totalSupplyRaw: supplyBig !== null ? supplyBig.toString() : null, goPlusTotalSupply: num(sec.gp.data?.total_supply) },
    sources: ["goplus", "dexscreener", "geckoterminal", "public-json-rpc"],
    warnings,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}

// ---------------- 7. compare ----------------
export async function tokenCompare(body = {}) {
  const t0 = Date.now();
  let tokens = body.tokens ?? body.addresses;
  if (typeof tokens === "string") tokens = tokens.split(",").map(s => s.trim()).filter(Boolean);
  if (!Array.isArray(tokens) && (body.addressA || body.addressB)) tokens = [body.addressA, body.addressB].filter(Boolean);
  if (!Array.isArray(tokens) || tokens.length === 0) {
    tokens = [DEFAULT_EVM, "0x4200000000000000000000000000000000000006"];
  }
  if (tokens.length < 2 || tokens.length > 5) throw new InputError("Provide 2 to 5 tokens to compare");
  const defaultChain = normChain(body.chain, "base") || "base";
  const specs = tokens.map(t => (typeof t === "string" ? { [isEvm(t) || isSol(t) && !t.startsWith("0x") ? "address" : "symbol"]: t, chain: defaultChain } : { ...(t || {}), chain: t?.chain || defaultChain }));

  const results = await Promise.all(specs.map(async spec => {
    const chain = normChain(spec.chain, defaultChain) || defaultChain;
    try {
      const secChain = ["base", "ethereum", "arbitrum", "bsc", "polygon"].includes(chain) ? chain : "base";
      const [snap, sec] = await Promise.all([
        tokenSnapshot({ address: spec.address, symbol: spec.symbol, chain }),
        tokenSecurity({ address: spec.address, symbol: spec.symbol, chain: secChain }),
      ]);
      const composite = (() => {
        const safety = sec.safetyScore ?? 40;
        const liq = snap.totalLiquidityUsd || 0;
        const liqScore = Math.max(0, Math.min(100, (Math.log10(Math.max(liq, 1)) - 3) * 25)); // $1k->0, $10M->100
        const bp = snap.buyPressure24hPct ?? 50;
        return Math.round(safety * 0.55 + liqScore * 0.3 + bp * 0.15);
      })();
      return {
        token: { name: snap.token.name || sec.token.name, symbol: snap.token.symbol || sec.token.symbol, address: snap.token.address, chain: snap.token.chain },
        priceUsd: snap.priceUsd,
        priceChange24hPct: snap.priceChangePct.h24,
        liquidityUsd: snap.totalLiquidityUsd,
        volume24hUsd: snap.volumeUsd.h24,
        marketCap: snap.marketCap,
        fdv: snap.fdv,
        buySellRatio24h: snap.buySellRatio24h,
        buyPressure24hPct: snap.buyPressure24hPct,
        safetyScore: sec.safetyScore,
        riskLevel: sec.riskLevel,
        honeypot: sec.honeypot,
        buyTaxPct: sec.buyTaxPct,
        sellTaxPct: sec.sellTaxPct,
        isMintable: sec.isMintable,
        holderCount: sec.holderCount,
        top10HolderPercent: sec.top10HolderPercent,
        redFlags: sec.redFlags,
        compositeScore: composite,
      };
    } catch (e) {
      return { token: { address: spec.address || null, symbol: spec.symbol || null, chain }, error: e.message, compositeScore: null };
    }
  }));

  const ok = results.filter(r => !r.error);
  const winner = (key, dir = "max", filter = () => true) => {
    const c = ok.filter(r => r[key] !== null && r[key] !== undefined && filter(r));
    if (!c.length) return null;
    const best = c.reduce((a, b) => (dir === "max" ? (b[key] > a[key] ? b : a) : (b[key] < a[key] ? b : a)));
    return { symbol: best.token.symbol, address: best.token.address, chain: best.token.chain, [key]: best[key] };
  };
  const categoryWinners = {
    safest: winner("safetyScore"),
    mostLiquid: winner("liquidityUsd"),
    highestVolume24h: winner("volume24hUsd"),
    bestBuyPressure: winner("buyPressure24hPct"),
    overallLeader: winner("compositeScore"),
  };
  const ranking = [...ok].sort((a, b) => b.compositeScore - a.compositeScore).map((r, i) => ({ rank: i + 1, symbol: r.token.symbol, address: r.token.address, compositeScore: r.compositeScore }));
  const leader = categoryWinners.overallLeader;
  return {
    report: "token-compare",
    tokensCompared: results.length,
    matrix: results,
    categoryWinners,
    ranking,
    summary: leader
      ? "Overall leader: " + (leader.symbol || leader.address) + " (composite " + leader.compositeScore + "/100). Safest: " + (categoryWinners.safest?.symbol || "n/a") + ", most liquid: " + (categoryWinners.mostLiquid?.symbol || "n/a") + ", highest 24h volume: " + (categoryWinners.highestVolume24h?.symbol || "n/a") + ". Composite = 55% safety + 30% liquidity depth + 15% buy pressure. Not financial advice."
      : "No tokens could be analyzed.",
    sources: ["dexscreener", "goplus"],
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
  };
}
