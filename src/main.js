// ChainPulse Apify Actor: Live token snapshots, DeFi yields, token security scans, wallet profiles & trending DEX pools.
// 100% public unauthenticated APIs, Pay-Per-Event charging via Actor.charge().
import { Actor, log } from "apify";
import {
  tokenSnapshot,
  defiYields,
  tokenSecurity,
  walletProfile,
  baseTrending,
  tokenDueDiligence,
  tokenCompare,
} from "./lib/handlers.js";

const EVENTS = {
  "token-snapshot": "token-snapshot",
  "defi-yields": "defi-yields",
  "token-security": "token-security",
  "wallet-profile": "wallet-profile",
  "trending-pools": "trending-pools",
  "token-due-diligence": "token-due-diligence",
  "token-compare": "token-compare",
};

const DEFAULT_TARGETS = {
  "token-snapshot": ["USDC"],
  "token-security": ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
  "wallet-profile": ["0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"],
  "token-due-diligence": ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
};

function parseTarget(raw) {
  if (typeof raw === "string") {
    const t = raw.trim();
    return t ? { target: t } : null;
  }
  if (raw && typeof raw === "object") return raw;
  return null;
}

await Actor.init();
try {
  const input = (await Actor.getInput()) || {};
  const mode = Object.keys(EVENTS).includes(input.mode) ? input.mode : "token-snapshot";
  const chain = input.chain || "base";
  const maxItems = Math.min(200, Math.max(1, Number(input.maxItems) || 25));
  const rawTargets = Array.isArray(input.targets) && input.targets.length > 0
    ? input.targets
    : (DEFAULT_TARGETS[mode] || []);
  const targets = rawTargets.map(parseTarget).filter(Boolean).slice(0, maxItems);

  await Actor.charge({ eventName: "apify-actor-start" }).catch(() => {});

  if (mode === "defi-yields" || mode === "trending-pools") {
    try {
      const result = mode === "defi-yields"
        ? await defiYields({ chain, symbol: targets[0]?.target })
        : await baseTrending({ chain });
      await Actor.charge({ eventName: EVENTS[mode] }).catch(err => log.warning("charge failed: " + err?.message));
      await Actor.pushData({ mode, chain, target: targets[0]?.target || chain, ok: true, result });
      await Actor.setStatusMessage(`Done: fetched ${mode} on ${chain}.`, { isTerminal: true });
    } catch (err) {
      await Actor.pushData({ mode, chain, target: chain, ok: false, error: err?.message || String(err) });
      await Actor.setStatusMessage("Failed: " + (err?.message || String(err)), { isTerminal: true });
    }
    await Actor.exit();
  }

  if (mode === "token-compare") {
    const list = targets.map(t => t.address || t.symbol || t.target).filter(Boolean);
    const tokens = list.length >= 2 ? list.slice(0, 5) : ["USDC", "WETH"];
    try {
      const result = await tokenCompare({ chain, tokens });
      await Actor.charge({ eventName: EVENTS[mode] }).catch(err => log.warning("charge failed: " + err?.message));
      await Actor.pushData({ mode, chain, target: tokens.join(","), ok: true, result });
      await Actor.setStatusMessage(`Done: compared ${tokens.join(", ")} on ${chain}.`, { isTerminal: true });
    } catch (err) {
      await Actor.pushData({ mode, chain, target: tokens.join(","), ok: false, error: err?.message || String(err) });
      await Actor.setStatusMessage("Failed: " + (err?.message || String(err)), { isTerminal: true });
    }
    await Actor.exit();
  }

  let ok = 0;
  let failed = 0;
  let limitHit = false;

  for (const item of targets) {
    if (limitHit) break;
    const itemChain = item.chain || chain;
    const label = item.target || item.symbol || item.address || JSON.stringify(item);
    const isAddr = typeof label === "string" && /^0x[a-fA-F0-9]{40}$/.test(label);
    const row = { mode, chain: itemChain, target: label, ok: false };
    try {
      let result;
      if (mode === "token-snapshot") {
        result = await tokenSnapshot({ chain: itemChain, ...(isAddr ? { address: label } : { symbol: label }) });
      } else if (mode === "token-security") {
        result = await tokenSecurity({ chain: itemChain, address: item.address || label });
      } else if (mode === "wallet-profile") {
        result = await walletProfile({ address: item.address || label, chain: itemChain });
      } else if (mode === "token-due-diligence") {
        result = await tokenDueDiligence({ chain: itemChain, ...(isAddr ? { address: label } : { symbol: label }) });
      }
      row.result = result;
      row.ok = true;
      const charge = await Actor.charge({ eventName: EVENTS[mode] }).catch(err => {
        log.warning("charge failed: " + err?.message);
        return null;
      });
      if (charge && charge.eventChargeLimitReached) limitHit = true;
    } catch (err) {
      row.error = err?.message || String(err);
    }
    row.ok ? ok++ : failed++;
    await Actor.pushData(row);
  }

  await Actor.setStatusMessage(
    `Done: ${ok} ok, ${failed} failed${limitHit ? " (stopped: spending limit reached)" : ""}.`,
    { isTerminal: true }
  );
} finally {
  await Actor.exit();
}
