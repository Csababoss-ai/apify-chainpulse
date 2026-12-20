# ChainPulse: Token Snapshots, DeFi Yields & On-Chain Intel

Built by **[Rolenod](https://rolenod.com)** — production on-chain intelligence tools for AI agents, DeFi analysts, and crypto workflows.

## What it does

Query real-time multi-chain token data, DeFi yields, security checks, and trending pools in one run — **zero API keys required**, using 100% public unauthenticated APIs (DexScreener, DeFiLlama, GoPlus, GeckoTerminal, public RPCs):

- **`token-snapshot`**: Live price, liquidity, volume, FDV, and top DEX pairs for any token symbol or address.
- **`defi-yields`**: Top DeFiLlama yield pools filtered by chain and optional token symbol.
- **`token-security`**: GoPlus honeypot, mintability, ownership, and tax risk checks for EVM tokens.
- **`wallet-profile`**: Public on-chain balance and multi-chain activity summary for any EVM wallet.
- **`trending-pools`**: Live trending DEX liquidity pools on Base, Ethereum, Arbitrum, and more.
- **`token-due-diligence`**: Combined market snapshot + security risk report.
- **`token-compare`**: Side-by-side comparison of 2–5 tokens.

## Input example

```json
{
  "mode": "token-snapshot",
  "chain": "base",
  "targets": ["USDC", "WETH"],
  "maxItems": 25
}
```

Works out of the box with empty input `{}` (defaults to `token-snapshot` for `USDC` on `base`).

## Output

One clean JSON item per target pushed to the default Apify Dataset with `mode`, `chain`, `target`, `ok`, and full structured `result`. Failed targets are recorded with `"ok": false` and are **not charged**.

## Also available as an API & MCP server

- **RapidAPI Hub (credit card, free tier + paid plans):** [https://rapidapi.com/rolenod/api/chainpulse](https://rapidapi.com/rolenod/api/chainpulse)
- **Full API Catalog, x402 Pay-Per-Call & MCP Server:** [https://rolenod.com](https://rolenod.com)
