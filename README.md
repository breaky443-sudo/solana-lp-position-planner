# Solana LP Position Planner

**Live demo:** https://breaky443-sudo.github.io/solana-lp-position-planner/

A single-page web app for the Superteam + CoinGecko **Long Tail** hackathon,
Trading & Financial Markets track. It helps liquidity providers decide where to
put money on Solana DEXes — with every number traceable to live API data and
every assumption shown next to the number it affects.

Submission: [Long Tail — Trading & Financial Markets](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/) · Builder profile: [grubby-indigo-68](https://superteam.fun/earn/t/grubby-indigo-68)

## What it does

- **Discover** — top Solana pools by 24h volume (Raydium / Orca / Meteora),
  filterable by DEX, or search by token symbol, token mint, or pool address.
- **Pool detail** — live volume, fees, liquidity, transactions, 90-day price
  history (OHLCV) from CoinGecko onchain data.
- **LP planner** — projected fee income vs impermanent loss (IL) over 7 / 30 /
  90 days, break-even days, and net APY after IL. Every result shows its
  workings and assumptions.
- **Compare** — the same pair's pools across DEXes, side by side, with the
  planner applied to each.
- **Risk flags** — low liquidity, very new pool, very high volatility, sharp
  24h move, low fee turnover, oversized position share.
- **Wallet** — connect Phantom / Solflare (read-only), see your token balances
  in USD, and size a planned position as a % of a balance you actually hold.
  Paper planning only — the app never asks you to sign a transaction.

## How to run it

No build step. Serve the folder over HTTP (browsers block `fetch` from
`file://`) and open it:

```bash
cd app
python3 -m http.server 8000
# open http://localhost:8000
```

Or host the folder on any static host (GitHub Pages, Vercel, Netlify, …).

## Data sources — no API key needed to start

| Layer | Without a key (default) | With a CoinGecko API key |
|---|---|---|
| Pool list, pool detail, OHLCV, token prices | GeckoTerminal public API (`api.geckoterminal.com`) — CoinGecko's onchain data API, free, no key, 30 req/min | CoinGecko Pro onchain endpoints (`pro-api.coingecko.com/api/v3/onchain/...`) — same response shape, higher limits, exclusive endpoints |
| Token search (symbol → Solana mint) | CoinGecko public API (`api.coingecko.com/api/v3/search`, `/coins/{id}`) | Same, with the key attached |

The app caches aggressively (top pools 2 min, pool detail 1 min, OHLCV 5 min)
and throttles requests so it stays inside the free limits. If the free API
returns 429 it backs off and retries instead of failing silently.

### Adding a CoinGecko API key (optional)

1. Claim the free Analyst key for the hackathon (form closes 12 Dec 2026).
2. Either:
   - paste it into **Settings → CoinGecko API key** in the app (stored only in
     your browser's `localStorage`, never sent anywhere except CoinGecko), or
   - copy `config.example.js` to `config.js` and fill in `apiKey`.
3. The header switches to "Live data: CoinGecko Pro API" and onchain calls go
   to `pro-api.coingecko.com`.

Never commit a real key. `.env.example` documents the same setting for
server-side / future use; `config.js` is git-ignored.

> Verified 2026-12-06: the free Analyst key returns HTTP 200 from
> `pro-api.coingecko.com/api/v3/onchain/networks/solana/pools` with live pool
> data (SOL/USDC 24h volume ~$13.1M at test time).

## How CoinGecko API is used

- **Pool discovery** — top Solana pools, per-DEX pool lists, pools for a
  token (`/networks/solana/pools`, `/dexes/{dex}/pools`,
  `/tokens/{address}/pools`).
- **Pool detail** — reserve (liquidity), 24h volume, transactions, price
  changes, pool creation time (`/networks/solana/pools/{address}`).
- **Price history** — daily OHLCV candles, up to 90 days
  (`/networks/solana/pools/{address}/ohlcv/day`), used for the price chart,
  realised volatility, and the realised price-move scenario in the planner.
- **Token prices** — USD prices for wallet balances
  (`/networks/solana/tokens/multi/{addresses}`).
- **Token search** — symbol → CoinGecko coin → Solana contract address
  (`api.coingecko.com/api/v3/search`, `/coins/{id}`).

All data shown is attributed on screen: **"Data by CoinGecko API"**.

## How Solana is used

- **Onchain pool data** — every pool, price, volume and liquidity figure is
  Solana onchain data served by CoinGecko's onchain endpoints (network id
  `solana`).
- **Wallet** — Phantom (`window.solana`) and Solflare (`window.solflare`)
  connect read-only; balances come from Solana JSON-RPC
  (`getTokenAccountsByOwner`, `getBalance`) against a public mainnet RPC.
  Balances are priced with CoinGecko data so a position can be sized in the
  user's own wallet's terms.
- **No transactions** — the app is a planner. It never constructs, signs, or
  sends a transaction.

## The maths (shown in-app, next to every result)

All calculations are in `app.js` (`LP_MATH`) and are unit-tested — see
`docs/NOTES.md` for the verification log.

- **Fee income** — `daily fees = 24h volume × LP fee rate × (your investment ÷ pool liquidity)`.
  Assumes volume stays at the last-24h level; the LP fee rate is an input
  (default 0.25%, the Raydium AMM rate — Orca Whirlpool tiers are
  0.01–1%, Meteora DLMM fees are dynamic, so adjust it to your pool's tier).
- **Impermanent loss** — standard constant-product formula for a 50/50 pool:
  `IL(r) = 2√r / (1 + r) − 1`, where `r` is the price ratio (new ÷ old).
  Concentrated-liquidity positions (CLMM / DLMM) have different IL — the
  planner flags this as an approximation for those pools.
- **Price-move scenario** — defaults to the pool's *realised* price change
  over the chosen horizon (from its own OHLCV); a slider lets you test any
  ±move instead.
- **Break-even days** — `|IL $ amount| ÷ daily fee income`. Zero if there is
  no IL at the scenario price.
- **Net APY after IL** — `(net gain ÷ investment) × (365 ÷ horizon days)`,
  annualised from the horizon projection (labelled as such).
- **Volatility** — standard deviation of daily log returns from the OHLCV
  closes, annualised with √365.

## Screenshots

Screenshots from the live app (no-key mode, GeckoTerminal public API):

![Discover — top pools by volume](screenshots/01-discover.png)
![Pool detail and price history](screenshots/02-pool-detail.png)
![LP planner — fees vs impermanent loss](screenshots/03-planner.png)
![Compare pools and wallet sizing](screenshots/04-compare-wallet.png)

## Judging criteria (how this entry maps to them)

- **Usefulness** — LPs lose money to IL more often than to fees; this answers
  "will this pool pay me back, and when?" before any money moves.
- **CoinGecko data at work** — every figure is live CoinGecko onchain data;
  nothing is hard-coded or fabricated.
- **Execution** — static, no build step, works with no key; degrades honestly
  (error states, never fake numbers) when the API is unreachable.
- **Solana integration** — onchain pool data + read-only wallet balances.
- **Design and demo** — one page, one job, workings visible.

## Disclaimer

Educational planning tool, not financial advice. Projections assume volume
stays at the last-24h level and use the standard 50/50 constant-product IL
model; real concentrated-liquidity positions behave differently. Past volume
and volatility do not predict future returns.

## Attribution

Data by CoinGecko API. Built for the Superteam + CoinGecko Long Tail
hackathon, Dec 2026.
