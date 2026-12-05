/* Solana LP Position Planner — app.js
 * Single-file front end. No build step. Data: CoinGecko API
 * (GeckoTerminal public API when no key is set; CoinGecko Pro onchain
 * endpoints when a key is set; CoinGecko public API for token search).
 * Pure maths lives in LP_MATH and is exported for node-based tests.
 */
(function () {
"use strict";

/* ------------------------------------------------------------------ */
/* Config & constants                                                  */
/* ------------------------------------------------------------------ */
var GT_BASE = "https://api.geckoterminal.com/api/v2";
var CG_PUBLIC = "https://api.coingecko.com/api/v3";
var CG_PRO = "https://pro-api.coingecko.com/api/v3";
var SOLANA_RPC = "https://api.mainnet-beta.solana.com";
var TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

var DEX_FAMILY = {
  "raydium": "Raydium", "raydium-clmm": "Raydium",
  "orca": "Orca",
  "meteora": "Meteora", "meteora-dlmm": "Meteora",
  "meteora-damm-v2": "Meteora", "meteora-dbc": "Meteora"
};
// Fee tiers seen in the wild (used only as labelled defaults / options).
var FEE_NOTES = "Raydium AMM 0.25% (0.22% to LPs); Orca Whirlpool tiers 0.01–1%; Meteora DLMM fees are dynamic. Adjust to your pool's real tier.";

var POPULAR_MINTS = {
  "So11111111111111111111111111111111111111112": "SOL",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USDC",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": "USDT",
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263": "BONK",
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": "JUP",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkfaV3cD3RwR4D2qS": "RAY"
};

/* ------------------------------------------------------------------ */
/* Pure maths — LP_MATH (no DOM, no fetch; unit-tested from node)      */
/* ------------------------------------------------------------------ */
var LP_MATH = {
  // Impermanent loss for a 50/50 constant-product pool.
  // r = new price / old price of the base token in pool terms.
  ilFromRatio: function (r) {
    if (!(r > 0)) return 0;
    return (2 * Math.sqrt(r)) / (1 + r) - 1;
  },

  // Full horizon projection. All inputs are plain numbers.
  plan: function (o) {
    var investment = o.investment || 0;
    var reserve = o.reserveUsd || 0;
    var volume24h = o.volume24h || 0;
    var feeRate = o.feeRate || 0;
    var days = o.horizonDays || 30;
    var priceRatio = o.priceRatio || 1;
    var share = reserve > 0 ? investment / reserve : 0;
    var dailyFees = volume24h * feeRate * share;
    var fees = dailyFees * days;
    var ilPct = LP_MATH.ilFromRatio(priceRatio);
    var ilUsd = investment * ilPct;
    var netGain = fees + ilUsd;
    var netValue = investment + netGain;
    var netApy = investment > 0 ? (netGain / investment) * (365 / days) : 0;
    var breakEvenDays = 0;
    if (ilUsd < 0) {
      breakEvenDays = dailyFees > 0 ? -ilUsd / dailyFees : Infinity;
    }
    return {
      share: share, dailyFees: dailyFees, fees: fees,
      ilPct: ilPct, ilUsd: ilUsd, netGain: netGain,
      netValue: netValue, netApy: netApy, breakEvenDays: breakEvenDays,
      feeYieldDaily: reserve > 0 ? (volume24h * feeRate) / reserve : 0
    };
  },

  // Realised price move over `days` from daily OHLCV candles.
  // candles: [{close, ts}] chronological (oldest first). Returns
  // {ratio, movePct, daysUsed} or null when there is not enough data.
  realisedMove: function (candles, days) {
    if (!candles || candles.length < 2) return null;
    var last = candles[candles.length - 1].close;
    var idx = Math.max(0, candles.length - 1 - days);
    var first = candles[idx].close;
    if (!(first > 0) || !(last > 0)) return null;
    return { ratio: last / first, movePct: (last / first - 1) * 100, daysUsed: candles.length - 1 - idx };
  },

  // Annualised volatility from daily closes (stdev of log returns * sqrt(365)).
  volatilityAnnualised: function (candles) {
    if (!candles || candles.length < 3) return null;
    var rets = [];
    for (var i = 1; i < candles.length; i++) {
      var a = candles[i - 1].close, b = candles[i].close;
      if (a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    if (rets.length < 2) return null;
    var mean = rets.reduce(function (s, x) { return s + x; }, 0) / rets.length;
    var vari = rets.reduce(function (s, x) { return s + (x - mean) * (x - mean); }, 0) / (rets.length - 1);
    return Math.sqrt(vari) * Math.sqrt(365);
  },

  // Risk flags. Thresholds are part of the output so the UI can show them.
  riskFlags: function (pool, volAnn, investment) {
    var flags = [];
    var reserve = parseFloat(pool.reserveUsd) || 0;
    var vol24 = parseFloat(pool.volume24h) || 0;
    var ageDays = pool.ageDays;
    var ch24 = parseFloat(pool.priceChange24h) || 0;
    var feeYield = pool.feeYieldDaily || 0;
    if (reserve > 0 && reserve < 100000)
      flags.push({ level: "warn", text: "Low liquidity — reserve $" + Math.round(reserve).toLocaleString() + " is under the $100k threshold. Exiting a large position can move the price." });
    if (ageDays != null && ageDays < 30)
      flags.push({ level: "warn", text: "Very new pool — created " + ageDays + " day(s) ago (under 30 days). Short track record, higher rug / migration risk." });
    if (volAnn != null && volAnn > 1.5)
      flags.push({ level: "danger", text: "Very high volatility — annualised " + Math.round(volAnn * 100) + "% (over 150%). Impermanent loss can grow fast." });
    if (Math.abs(ch24) > 10)
      flags.push({ level: "warn", text: "Sharp 24h move — price " + (ch24 > 0 ? "up " : "down ") + Math.abs(ch24).toFixed(1) + "% in 24h (over 10%)." });
    if (feeYield > 0 && feeYield < 0.0005)
      flags.push({ level: "warn", text: "Low fee turnover — daily fee yield " + (feeYield * 100).toFixed(3) + "% of liquidity is under 0.05%/day. Fees may not cover IL." });
    if (investment > 0 && reserve > 0 && investment / reserve > 0.05)
      flags.push({ level: "danger", text: "Oversized position — your $" + Math.round(investment).toLocaleString() + " would be over 5% of this pool's liquidity. Entry/exit slippage risk." });
    if (flags.length === 0)
      flags.push({ level: "ok", text: "No risk flags tripped at the current thresholds." });
    return flags;
  }
};

/* Export for node-based tests. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    LP_MATH: LP_MATH,
    normPool: normPool,
    fetchTopPools: fetchTopPools,
    fetchPoolDetail: fetchPoolDetail,
    fetchOHLCV: fetchOHLCV,
    fetchTokenPools: fetchTokenPools,
    fetchTokenPrices: fetchTokenPrices
  };
}

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */
function fmtUSD(n) {
  if (n == null || isNaN(n)) return "—";
  var a = Math.abs(n);
  if (a >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return "$" + (n / 1e3).toFixed(1) + "k";
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: n < 100 ? 2 : 0 });
}
function fmtNum(n, d) {
  if (n == null || isNaN(n)) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: d == null ? 2 : d });
}
function fmtPct(n, d) {
  if (n == null || isNaN(n)) return "—";
  var s = n > 0 ? "+" : "";
  return s + (n * 100).toFixed(d == null ? 1 : d) + "%";
}
function fmtSignedUSD(n) {
  if (n == null || isNaN(n)) return "—";
  return (n < 0 ? "−" : "+") + fmtUSD(Math.abs(n));
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function timeAgo(iso) {
  if (!iso) return "unknown";
  var days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days < 0) return "just now";
  if (days === 0) return "today";
  if (days === 1) return "1 day ago";
  if (days < 365) return days + " days ago";
  return Math.floor(days / 365) + "y ago";
}

/* ------------------------------------------------------------------ */
/* Cache + throttled fetch (respects free-tier limits)                 */
/* ------------------------------------------------------------------ */
var memCache = {};
var apiCalls = 0;
var lastCallAt = 0;
var queue = Promise.resolve();

function cacheGet(key) {
  var raw = null;
  try { raw = localStorage.getItem("lp_cache_" + key); } catch (e) { raw = memCache[key] || null; }
  if (!raw) return null;
  try {
    var obj = JSON.parse(raw);
    if (Date.now() - obj.t > obj.ttl) return null;
    return obj.v;
  } catch (e) { return null; }
}
function cacheSet(key, value, ttlMs) {
  var raw = JSON.stringify({ t: Date.now(), ttl: ttlMs, v: value });
  try { localStorage.setItem("lp_cache_" + key, raw); } catch (e) { memCache[key] = raw; }
}
function setApiStatus(msg) {
  apiCalls++;
  var el = typeof document !== "undefined" ? document.getElementById("api-status") : null;
  if (el) el.textContent = "API: " + msg + " · " + apiCalls + " call(s) this session";
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* Throttled JSON fetch with retry-on-429 and cache. minGap enforces the gap. */
function throttledJson(url, opts, cacheKey, ttlMs, minGap) {
  opts = opts || {};
  if (cacheKey) {
    var hit = cacheGet(cacheKey);
    if (hit) return Promise.resolve(hit);
  }
  var task = queue.then(function () {
    var gap = Date.now() - lastCallAt;
    var wait = Math.max(0, (minGap || 1100) - gap);
    return sleep(wait).then(function () { return attemptFetch(0); });
  });
  function attemptFetch(attempt) {
    lastCallAt = Date.now();
    return fetch(url, opts).then(function (resp) {
      if (resp.status === 429 && attempt < 2) {
        setApiStatus("rate-limited, retrying…");
        return sleep(5000).then(function () { return attemptFetch(attempt + 1); });
      }
      if (!resp.ok) {
        var err = new Error("HTTP " + resp.status + " from " + url);
        err.status = resp.status;
        throw err;
      }
      return resp.json();
    }).then(function (json) {
      if (cacheKey) cacheSet(cacheKey, json, ttlMs || 60000);
      setApiStatus("ok");
      return json;
    });
  }
  queue = task.catch(function () { /* keep the queue alive */ });
  return task;
}

/* ------------------------------------------------------------------ */
/* API key / data source                                               */
/* ------------------------------------------------------------------ */
function getApiKey() {
  try {
    var ls = localStorage.getItem("cg_api_key");
    if (ls) return ls;
  } catch (e) {}
  if (typeof window !== "undefined" && window.CG_CONFIG && window.CG_CONFIG.apiKey) return window.CG_CONFIG.apiKey;
  return "";
}
function usingPro() { return !!getApiKey(); }

/* Onchain call: Pro endpoint with key, else GeckoTerminal public API. */
function onchain(path, cacheKey, ttlMs) {
  if (usingPro()) {
    return throttledJson(CG_PRO + "/onchain" + path,
      { headers: { "x-cg-pro-api-key": getApiKey() } }, "pro" + cacheKey, ttlMs, 300);
  }
  return throttledJson(GT_BASE + path, {}, "gt" + cacheKey, ttlMs, 1100);
}
/* CoinGecko general API (search / coin detail). */
function cgGeneral(path, cacheKey, ttlMs) {
  if (usingPro()) {
    return throttledJson(CG_PRO + path,
      { headers: { "x-cg-pro-api-key": getApiKey() } }, "pro" + cacheKey, ttlMs, 300);
  }
  return throttledJson(CG_PUBLIC + path, {}, "cg" + cacheKey, ttlMs, 1100);
}

/* ------------------------------------------------------------------ */
/* API data layer — normalises GT / Pro responses into one pool shape  */
/* ------------------------------------------------------------------ */
function normPool(p) {
  var a = p.attributes || {};
  var dexId = (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || "";
  var baseId = (p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id) || "";
  var quoteId = (p.relationships && p.relationships.quote_token && p.relationships.quote_token.data && p.relationships.quote_token.data.id) || "";
  var mintOf = function (id) { return id.indexOf("solana_") === 0 ? id.slice(7) : id; };
  var created = a.pool_created_at || null;
  return {
    id: p.id,
    address: a.address || "",
    name: a.name || "",
    dexId: dexId,
    dexFamily: DEX_FAMILY[dexId] || "Other",
    baseMint: mintOf(baseId),
    quoteMint: mintOf(quoteId),
    baseSymbol: (a.name || "").split(" / ")[0] || "",
    quoteSymbol: (a.name || "").split(" / ")[1] || "",
    priceUsd: parseFloat(a.base_token_price_usd) || 0,
    reserveUsd: parseFloat(a.reserve_in_usd) || 0,
    volume24h: parseFloat((a.volume_usd || {}).h24) || 0,
    volume6h: parseFloat((a.volume_usd || {}).h6) || 0,
    priceChange24h: parseFloat((a.price_change_percentage || {}).h24) || 0,
    txns24h: ((a.transactions || {}).h24 || {}),
    createdAt: created,
    ageDays: created ? Math.max(0, Math.floor((Date.now() - new Date(created).getTime()) / 86400000)) : null,
    fdvUsd: parseFloat(a.fdv_usd) || 0
  };
}
function fetchTopPools() {
  return Promise.all([
    onchain("/networks/solana/pools?page=1", "top1", 120000),
    onchain("/networks/solana/pools?page=2", "top2", 120000)
  ]).then(function (pages) {
    var all = [];
    pages.forEach(function (pg) { (pg.data || []).forEach(function (p) { all.push(normPool(p)); }); });
    var seen = {};
    all = all.filter(function (p) { if (seen[p.address]) return false; seen[p.address] = 1; return true; });
    all.sort(function (x, y) { return y.volume24h - x.volume24h; });
    return all;
  });
}
function fetchPoolDetail(address) {
  return onchain("/networks/solana/pools/" + address, "pool_" + address, 60000)
    .then(function (json) { return normPool(json.data); });
}
function fetchOHLCV(address) {
  return onchain("/networks/solana/pools/" + address + "/ohlcv/day?aggregate=1&limit=90",
    "ohlcv_" + address, 300000).then(function (json) {
    var list = ((json.data || {}).attributes || {}).ohlcv_list || [];
    return list.map(function (c) {
      return { ts: c[0] * 1000, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
    }).reverse(); // chronological, oldest first
  });
}
function fetchTokenPools(mint) {
  return onchain("/networks/solana/tokens/" + mint + "/pools?page=1", "tpools_" + mint, 120000)
    .then(function (json) { return (json.data || []).map(normPool); });
}
function fetchTokenPrices(mints) {
  if (!mints.length) return Promise.resolve({});
  var chunks = [];
  for (var i = 0; i < mints.length; i += 30) chunks.push(mints.slice(i, i + 30));
  return Promise.all(chunks.map(function (ch) {
    return onchain("/networks/solana/tokens/multi/" + ch.join(","), "tpx_" + ch.join("_").slice(0, 60), 60000);
  })).then(function (pages) {
    var out = {};
    pages.forEach(function (pg) {
      (pg.data || []).forEach(function (t) {
        var a = t.attributes || {};
        out[a.address] = { symbol: a.symbol || "", priceUsd: parseFloat(a.price_usd) || 0, name: a.name || "" };
      });
    });
    return out;
  });
}
/* Symbol -> Solana mint via CoinGecko search + coin detail. */
function searchBySymbol(q) {
  return cgGeneral("/search?query=" + encodeURIComponent(q), "search_" + q.toLowerCase(), 300000)
    .then(function (json) {
      var coins = json.coins || [];
      var chain = coins.map(function (c) {
        return cgGeneral("/coins/" + c.id + "?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false",
          "coin_" + c.id, 3600000).then(function (detail) {
          var addr = detail.platforms && detail.platforms.solana;
          return addr ? { coinId: c.id, symbol: c.symbol, name: c.name, mint: addr } : null;
        }).catch(function () { return null; });
      });
      return Promise.all(chain).then(function (found) {
        return found.filter(Boolean).slice(0, 5);
      });
    });
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
var state = {
  topPools: [],
  dexFilter: "all",
  pool: null,          // normalised pool object
  candles: [],         // [{ts,open,high,low,close,volume}] chronological
  volAnn: null,
  horizonDays: 7,
  feeRate: 0.0025,
  movePct: 0,          // scenario price move in %
  moveFromHistory: true,
  wallet: null         // {address, balances:[{mint,symbol,uiAmount,priceUsd,usd}]}
};

function $(id) { return document.getElementById(id); }
function isBase58Address(s) {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "");
}

/* ------------------------------------------------------------------ */
/* Discover — top pools table                                          */
/* ------------------------------------------------------------------ */
function renderTopPools() {
  var wrap = $("pool-table-wrap");
  var list = state.topPools.filter(function (p) {
    return state.dexFilter === "all" || p.dexFamily.toLowerCase() === state.dexFilter;
  }).slice(0, 20);
  if (!list.length) {
    wrap.innerHTML = '<div class="empty">No pools found for this filter — try another DEX or reload.</div>';
    return;
  }
  var html = '<table><thead><tr><th>Pool</th><th>DEX</th><th>Price (USD)</th>' +
    '<th>24h volume</th><th>Liquidity</th><th>24h change</th><th>Daily fee yield*</th></tr></thead><tbody>';
  list.forEach(function (p) {
    var chg = p.priceChange24h;
    var feeYield = p.reserveUsd > 0 ? (p.volume24h * state.feeRate) / p.reserveUsd : 0;
    html += '<tr data-addr="' + esc(p.address) + '"' + (state.pool && state.pool.address === p.address ? ' class="selected"' : "") + '>' +
      '<td><b>' + esc(p.name) + '</b><br><span class="small muted mono">' + esc(p.address.slice(0, 10)) + '…' + esc(p.address.slice(-4)) + '</span></td>' +
      '<td><span class="pill dex-' + esc(p.dexFamily.toLowerCase()) + '">' + esc(p.dexFamily) + '</span></td>' +
      '<td>' + fmtUSD(p.priceUsd) + '</td>' +
      '<td>' + fmtUSD(p.volume24h) + '</td>' +
      '<td>' + fmtUSD(p.reserveUsd) + '</td>' +
      '<td class="' + (chg >= 0 ? "pos" : "neg") + '">' + fmtPct(chg / 100) + '</td>' +
      '<td>' + fmtPct(feeYield) + '</td></tr>';
  });
  html += '</tbody></table>';
  wrap.innerHTML = html;
  $("pool-table-note").textContent = "* Daily fee yield = 24h volume × " + (state.feeRate * 100).toFixed(2) + "% LP fee rate ÷ liquidity. It assumes volume stays at the last-24h level. Sorted by 24h volume, " +
    list.length + " shown. Data by CoinGecko API.";
  wrap.querySelectorAll("tbody tr").forEach(function (tr) {
    tr.addEventListener("click", function () { selectPool(tr.getAttribute("data-addr")); });
  });
}
function loadTopPools() {
  $("pool-table-wrap").innerHTML = '<div class="empty">Loading top pools…</div>';
  fetchTopPools().then(function (pools) {
    state.topPools = pools;
    renderTopPools();
    if (!state.pool && pools.length) selectPool(pools[0].address);
  }).catch(function (err) {
    $("pool-table-wrap").innerHTML = '<div class="error">Could not load pools from the CoinGecko API (' + esc(err.message) + '). Check your connection and <button class="ghost small" onclick="location.reload()">retry</button>.</div>';
  });
}

/* ------------------------------------------------------------------ */
/* Pool detail + chart                                                 */
/* ------------------------------------------------------------------ */
function selectPool(address) {
  var cached = state.topPools.filter(function (p) { return p.address === address; })[0];
  $("pool-detail").hidden = false;
  $("planner").hidden = false;
  $("compare").hidden = false;
  $("risks").hidden = false;
  $("pool-name").textContent = cached ? cached.name : "Loading…";
  Promise.all([fetchPoolDetail(address), fetchOHLCV(address)]).then(function (res) {
    state.pool = res[0];
    state.candles = res[1];
    state.volAnn = LP_MATH.volatilityAnnualised(state.candles);
    // Default scenario = realised move over the horizon (from real candles).
    applyHistoryMove();
    renderPoolDetail();
    drawChart();
    renderPlanner();
    renderRisks();
    renderCompare();
    renderTopPools(); // mark selected row
  }).catch(function (err) {
    $("pool-name").textContent = "Could not load pool " + address + " (" + err.message + ").";
  });
}
function renderPoolDetail() {
  var p = state.pool;
  $("pool-detail-sub").textContent = "Pool on " + p.dexFamily + " · created " + timeAgo(p.createdAt) + " · Data by CoinGecko API.";
  $("pool-dex-pill").innerHTML = ' <span class="pill dex-' + esc(p.dexFamily.toLowerCase()) + '">' + esc(p.dexFamily) + '</span>';
  $("pool-address").innerHTML = '<a href="https://solscan.io/account/' + esc(p.address) + '" target="_blank" rel="noopener">' + esc(p.address) + ' ↗ Solscan</a>';
  var tx = p.txns24h || {};
  var buys = tx.buys || 0, sells = tx.sells || 0;
  $("pool-stats").innerHTML =
    stat("Price (base token)", fmtUSD(p.priceUsd), p.baseSymbol + " in USD") +
    stat("Liquidity (reserve)", fmtUSD(p.reserveUsd), "USD value locked in pool") +
    stat("24h volume", fmtUSD(p.volume24h), "6h: " + fmtUSD(p.volume6h)) +
    stat("24h change", fmtPct(p.priceChange24h / 100), "base token price") +
    stat("24h transactions", fmtNum(buys + sells), buys + " buys · " + sells + " sells") +
    stat("Pool age", p.ageDays == null ? "—" : p.ageDays + " days", "created " + timeAgo(p.createdAt)) +
    stat("FDV", fmtUSD(p.fdvUsd), "fully diluted valuation");
  function stat(label, value, note) {
    return '<div class="stat"><div class="label">' + esc(label) + '</div><div class="value">' + esc(value) + '</div><div class="note">' + esc(note) + '</div></div>';
  }
}
function drawChart() {
  var cv = $("price-chart");
  if (!cv || !state.candles.length) return;
  var ctx = cv.getContext("2d");
  var W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  var closes = state.candles.map(function (c) { return c.close; });
  var vols = state.candles.map(function (c) { return c.volume; });
  var min = Math.min.apply(null, closes), max = Math.max.apply(null, closes);
  var vmax = Math.max.apply(null, vols);
  if (max === min) max = min + 1;
  var pad = 12, chartH = H * 0.72;
  // volume bars
  ctx.fillStyle = "rgba(109,179,242,0.25)";
  state.candles.forEach(function (c, i) {
    var x = pad + (i / (state.candles.length - 1)) * (W - pad * 2);
    var bh = (c.volume / vmax) * (H - chartH - 16);
    ctx.fillRect(x - 1, H - 8 - bh, 2.5, bh);
  });
  // price line
  ctx.strokeStyle = "#2dd4a7"; ctx.lineWidth = 2; ctx.beginPath();
  state.candles.forEach(function (c, i) {
    var x = pad + (i / (state.candles.length - 1)) * (W - pad * 2);
    var y = pad + (1 - (c.close - min) / (max - min)) * (chartH - pad);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  // labels
  ctx.fillStyle = "#8fa1bd"; ctx.font = "12px sans-serif";
  ctx.fillText(fmtUSD(max), 6, 16);
  ctx.fillText(fmtUSD(min), 6, chartH + 2);
  var first = state.candles[0], last = state.candles[state.candles.length - 1];
  var chg = (last.close / first.close - 1) * 100;
  $("chart-note").textContent = state.candles.length + " daily candles · " +
    new Date(first.ts).toLocaleDateString() + " → " + new Date(last.ts).toLocaleDateString() +
    " · change over period: " + (chg >= 0 ? "+" : "") + chg.toFixed(1) + "% · Data by CoinGecko API.";
}

/* ------------------------------------------------------------------ */
/* Planner                                                             */
/* ------------------------------------------------------------------ */
function applyHistoryMove() {
  var rm = LP_MATH.realisedMove(state.candles, state.horizonDays);
  if (rm) {
    state.movePct = Math.max(-80, Math.min(300, rm.movePct));
    state.moveFromHistory = true;
  } else {
    state.movePct = 0;
    state.moveFromHistory = false;
  }
  var slider = $("in-move");
  if (slider) slider.value = Math.round(state.movePct);
  var lbl = $("move-label");
  if (lbl) lbl.textContent = (state.movePct >= 0 ? "+" : "") + Math.round(state.movePct) + "%";
  var note = $("move-source-note");
  if (note) note.textContent = rm
    ? "Default = realised move over the last " + rm.daysUsed + " day(s) from this pool's own OHLCV."
    : "No price history available — scenario set to 0%.";
}
function plannerInputs() {
  return {
    investment: parseFloat($("in-invest").value) || 0,
    reserveUsd: state.pool ? state.pool.reserveUsd : 0,
    volume24h: state.pool ? state.pool.volume24h : 0,
    feeRate: state.feeRate,
    horizonDays: state.horizonDays,
    priceRatio: 1 + state.movePct / 100
  };
}
function renderPlanner() {
  if (!state.pool) return;
  var inp = plannerInputs();
  var r = LP_MATH.plan(inp);
  var be = r.breakEvenDays === Infinity ? "never at current volume" :
    r.breakEvenDays === 0 ? "0 days — fees from day one" : r.breakEvenDays.toFixed(1) + " days";
  $("planner-results").innerHTML =
    resStat("Projected fees (" + inp.horizonDays + "d)", fmtUSD(r.fees), fmtUSD(r.dailyFees) + " / day at current volume") +
    resStat("Impermanent loss", fmtSignedUSD(r.ilUsd), fmtPct(r.ilPct) + " of your investment") +
    resStat("Net value after " + inp.horizonDays + "d", fmtUSD(r.netValue), "net gain " + fmtSignedUSD(r.netGain)) +
    resStat("Net APY after IL", fmtPct(r.netApy), "annualised from the " + inp.horizonDays + "d projection") +
    resStat("Break-even", be, "days until fees cover the IL") +
    resStat("Your pool share", fmtPct(r.share, 2), "of " + fmtUSD(inp.reserveUsd) + " liquidity");
  function resStat(label, value, note) {
    var cls = "";
    if (/loss/i.test(label) && r.ilUsd < 0) cls = "neg";
    if (/Net value/i.test(label) && r.netGain < 0) cls = "neg";
    if (/Net value/i.test(label) && r.netGain >= 0) cls = "pos";
    if (/Net APY/i.test(label)) cls = r.netApy >= 0 ? "pos" : "neg";
    return '<div class="stat"><div class="label">' + esc(label) + '</div><div class="value ' + cls + '">' + esc(value) + '</div><div class="note">' + esc(note) + '</div></div>';
  }
  var feeUsdDay = inp.volume24h * inp.feeRate;
  $("invest-share-note").textContent = inp.reserveUsd > 0
    ? "≈ " + fmtPct(inp.investment / inp.reserveUsd, 2) + " of pool liquidity" : "";
  $("planner-assumptions").innerHTML =
    "<b>Assumptions &amp; workings (so you can check the numbers):</b><ul>" +
    "<li>Daily fees = 24h volume " + fmtUSD(inp.volume24h) + " × LP fee rate " + (inp.feeRate * 100).toFixed(2) + "% × your share " + fmtPct(r.share, 2) + " = <b>" + fmtUSD(r.dailyFees) + "/day</b>. Assumes volume stays at the last-24h level.</li>" +
    "<li>Fee rate is an input, not API data: " + esc(FEE_NOTES) + "</li>" +
    "<li>Impermanent loss uses the standard 50/50 constant-product formula IL(r) = 2√r/(1+r) − 1 with r = " + (1 + state.movePct / 100).toFixed(3) + " (price move " + (state.movePct >= 0 ? "+" : "") + state.movePct.toFixed(1) + "%" + (state.moveFromHistory ? ", the pool's realised move over " + inp.horizonDays + " days" : ", your scenario") + "). " +
    "Concentrated-liquidity pools (CLMM / DLMM) have different IL — treat this as an approximation for those.</li>" +
    "<li>Net APY annualises the " + inp.horizonDays + "-day projection: (net gain ÷ investment) × (365 ÷ " + inp.horizonDays + ").</li>" +
    "<li>Pool figures are live: volume, liquidity and price from CoinGecko API at load time; refresh the page for fresh data. Data by CoinGecko API.</li>" +
    "</ul>";
}

/* ------------------------------------------------------------------ */
/* Compare — same pair on other DEXes                                  */
/* ------------------------------------------------------------------ */
function renderCompare() {
  var wrap = $("compare-wrap");
  if (!state.pool || !state.pool.baseMint) {
    wrap.innerHTML = '<div class="empty">No pair information for this pool.</div>';
    return;
  }
  wrap.innerHTML = '<div class="empty">Loading same-pair pools…</div>';
  fetchTokenPools(state.pool.baseMint).then(function (pools) {
    var pair = pools.filter(function (p) {
      return p.address !== state.pool.address &&
        ((p.baseSymbol === state.pool.baseSymbol && p.quoteSymbol === state.pool.quoteSymbol) ||
         (p.baseSymbol === state.pool.quoteSymbol && p.quoteSymbol === state.pool.baseSymbol));
    }).sort(function (a, b) { return b.volume24h - a.volume24h; }).slice(0, 3);
    var rows = [state.pool].concat(pair);
    var inp = plannerInputs();
    var html = '<table><thead><tr><th>Pool</th><th>DEX</th><th>24h volume</th><th>Liquidity</th>' +
      '<th>Daily fee yield*</th><th>Proj. fees (' + inp.horizonDays + 'd)</th><th>Net APY after IL†</th></tr></thead><tbody>';
    rows.forEach(function (p) {
      // IL for the comparison uses the same scenario move (not each pool's own history).
      var r = LP_MATH.plan({
        investment: inp.investment, reserveUsd: p.reserveUsd, volume24h: p.volume24h,
        feeRate: inp.feeRate, horizonDays: inp.horizonDays, priceRatio: 1 + state.movePct / 100
      });
      var isCurrent = p.address === state.pool.address;
      html += '<tr data-addr="' + esc(p.address) + '"' + (isCurrent ? ' class="selected"' : "") + '>' +
        '<td><b>' + esc(p.name) + '</b>' + (isCurrent ? ' <span class="pill">current</span>' : "") + '</td>' +
        '<td><span class="pill dex-' + esc(p.dexFamily.toLowerCase()) + '">' + esc(p.dexFamily) + '</span></td>' +
        '<td>' + fmtUSD(p.volume24h) + '</td>' +
        '<td>' + fmtUSD(p.reserveUsd) + '</td>' +
        '<td>' + fmtPct(r.feeYieldDaily) + '</td>' +
        '<td>' + fmtUSD(r.fees) + '</td>' +
        '<td class="' + (r.netApy >= 0 ? "pos" : "neg") + '">' + fmtPct(r.netApy) + '</td></tr>';
    });
    html += '</tbody></table><p class="small muted">* Daily fee yield = 24h volume × ' + (inp.feeRate * 100).toFixed(2) + '% fee rate ÷ liquidity. † Net APY uses the same ' +
      (state.movePct >= 0 ? "+" : "") + state.movePct.toFixed(1) + '% price-move scenario for every pool, so the comparison is like-for-like. Click a row to plan around that pool. Data by CoinGecko API.</p>';
    wrap.innerHTML = html;
    wrap.querySelectorAll("tbody tr").forEach(function (tr) {
      tr.addEventListener("click", function () { selectPool(tr.getAttribute("data-addr")); });
    });
  }).catch(function (err) {
    wrap.innerHTML = '<div class="error">Could not load same-pair pools (' + esc(err.message) + ').</div>';
  });
}

/* ------------------------------------------------------------------ */
/* Risks                                                               */
/* ------------------------------------------------------------------ */
function renderRisks() {
  if (!state.pool) return;
  var inp = plannerInputs();
  var feeYield = inp.reserveUsd > 0 ? (inp.volume24h * inp.feeRate) / inp.reserveUsd : 0;
  var pool = Object.assign({}, state.pool, { feeYieldDaily: feeYield });
  var flags = LP_MATH.riskFlags(pool, state.volAnn, inp.investment);
  $("risk-flags").innerHTML = flags.map(function (f) {
    return '<span class="flag ' + esc(f.level) + '">' + esc(f.text) + '</span>';
  }).join("") +
  (state.volAnn != null
    ? '<span class="flag info">Realised volatility (90d, annualised): ' + Math.round(state.volAnn * 100) + '% — from this pool\'s own daily closes.</span>'
    : "");
}

/* ------------------------------------------------------------------ */
/* Wallet — Phantom / Solflare, read-only                              */
/* ------------------------------------------------------------------ */
function detectWalletProvider() {
  if (typeof window === "undefined") return null;
  if (window.solana && window.solana.isPhantom) return { prov: window.solana, name: "Phantom" };
  if (window.solflare && window.solflare.isSolflare) return { prov: window.solflare, name: "Solflare" };
  if (window.solana) return { prov: window.solana, name: "Solana wallet" };
  return null;
}
function solanaRpc(method, params) {
  return fetch(SOLANA_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params })
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (j.error) throw new Error(j.error.message || "RPC error");
    return j.result;
  });
}
function loadWalletBalances(pubkey) {
  $("wallet-status").textContent = "Loading balances…";
  Promise.all([
    solanaRpc("getBalance", [pubkey]),
    solanaRpc("getTokenAccountsByOwner", [pubkey, { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed" }])
  ]).then(function (res) {
    var solLamports = res[0].value || 0;
    var accounts = ((res[1] || {}).value || []).map(function (a) {
      var info = a.account.data.parsed.info;
      return { mint: info.mint, uiAmount: parseFloat(info.tokenAmount.uiAmountString) || 0, decimals: info.tokenAmount.decimals };
    }).filter(function (t) { return t.uiAmount > 0; });
    var mints = accounts.map(function (t) { return t.mint; });
    return fetchTokenPrices(mints).then(function (prices) {
      var rows = accounts.map(function (t) {
        var px = prices[t.mint] || { symbol: POPULAR_MINTS[t.mint] || t.mint.slice(0, 6) + "…", priceUsd: 0 };
        return { mint: t.mint, symbol: px.symbol, uiAmount: t.uiAmount, priceUsd: px.priceUsd, usd: t.uiAmount * px.priceUsd };
      }).sort(function (a, b) { return b.usd - a.usd; });
      var solUsd = 0;
      if (solLamports > 0) {
        return fetchTokenPrices(["So11111111111111111111111111111111111111112"]).then(function (px) {
          var solPx = (px["So11111111111111111111111111111111111111112"] || {}).priceUsd || 0;
          solUsd = (solLamports / 1e9) * solPx;
          rows.unshift({ mint: "So11111111111111111111111111111111111111112", symbol: "SOL", uiAmount: solLamports / 1e9, priceUsd: solPx, usd: solUsd });
          return rows;
        });
      }
      return rows;
    });
  }).then(function (rows) {
    state.wallet.balances = rows;
    renderWalletBalances();
    $("wallet-status").textContent = "Connected: " + state.wallet.address.slice(0, 6) + "…" + state.wallet.address.slice(-4) +
      " · " + rows.length + " token(s) · priced by CoinGecko API.";
  }).catch(function (err) {
    $("wallet-status").textContent = "Could not load balances (" + err.message + "). The planner still works without a wallet.";
  });
}
function renderWalletBalances() {
  var wrap = $("wallet-balances");
  var rows = (state.wallet && state.wallet.balances) || [];
  if (!rows.length) {
    wrap.innerHTML = '<div class="empty">No token balances found (or prices unavailable).</div>';
    return;
  }
  var html = '<table><thead><tr><th>Token</th><th>Balance</th><th>Price (USD)</th><th>Value (USD)</th><th>Size a position</th></tr></thead><tbody>';
  rows.forEach(function (r, i) {
    html += '<tr><td><b>' + esc(r.symbol) + '</b><br><span class="small muted mono">' + esc(r.mint.slice(0, 10)) + '…</span></td>' +
      '<td>' + fmtNum(r.uiAmount, 4) + '</td><td>' + fmtUSD(r.priceUsd) + '</td><td>' + fmtUSD(r.usd) + '</td>' +
      '<td>' + [10, 25, 50, 100].map(function (pct) {
        return '<button class="ghost small size-btn" data-i="' + i + '" data-pct="' + pct + '">' + pct + '%</button>';
      }).join(" ") + '</td></tr>';
  });
  html += '</tbody></table><p class="small muted">“Size a position” sets the planner investment to that % of the token\'s USD value. Paper only — nothing is bought or deposited.</p>';
  wrap.innerHTML = html;
  wrap.querySelectorAll(".size-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var r = rows[parseInt(btn.getAttribute("data-i"), 10)];
      var pct = parseInt(btn.getAttribute("data-pct"), 10);
      $("in-invest").value = Math.max(0, Math.round(r.usd * pct / 100));
      renderPlanner();
      renderRisks();
      $("planner").scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}
function connectWallet() {
  var found = detectWalletProvider();
  if (!found) {
    $("wallet-status").textContent = "No Phantom or Solflare wallet detected in this browser. Install one to use wallet sizing — the planner works fine without it.";
    return;
  }
  $("wallet-status").textContent = "Waiting for " + found.name + "…";
  var p = found.prov.connect ? found.prov.connect() : Promise.reject(new Error("wallet has no connect()"));
  p.then(function (res) {
    var pubkey = (res && res.publicKey ? res.publicKey.toString() : found.prov.publicKey && found.prov.publicKey.toString()) || "";
    state.wallet = { address: pubkey, name: found.name, balances: [] };
    $("connect-btn").hidden = true;
    $("disconnect-btn").hidden = false;
    loadWalletBalances(pubkey);
  }).catch(function (err) {
    $("wallet-status").textContent = "Wallet connection failed or was rejected (" + (err && err.message ? err.message : err) + ").";
  });
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */
function doSearch() {
  var q = $("search-input").value.trim();
  var st = $("search-status");
  if (!q) { st.textContent = "Type a token symbol, mint, or pool address."; return; }
  st.textContent = "Searching…";
  if (isBase58Address(q)) {
    fetchPoolDetail(q).then(function (pool) {
      st.textContent = "Found pool " + pool.name + ".";
      state.topPools = [pool].concat(state.topPools.filter(function (p) { return p.address !== pool.address; }));
      renderTopPools();
      selectPool(pool.address);
    }).catch(function () {
      fetchTokenPools(q).then(function (pools) {
        if (!pools.length) throw new Error("no pools for this token");
        pools.sort(function (a, b) { return b.volume24h - a.volume24h; });
        st.textContent = "Found token with " + pools.length + " pool(s); showing the largest by volume.";
        state.topPools = pools.concat(state.topPools.filter(function (p) { return pools.indexOf(p) < 0; }));
        renderTopPools();
        selectPool(pools[0].address);
      }).catch(function () {
        st.textContent = "No pool or token found for that address.";
      });
    });
    return;
  }
  searchBySymbol(q).then(function (found) {
    if (!found.length) { st.textContent = "No Solana token found for “" + q + "”. Try a mint address."; return; }
    var mint = found[0].mint;
    st.textContent = "Found " + found[0].name + " (" + found[0].symbol + "). Loading its pools…";
    fetchTokenPools(mint).then(function (pools) {
      if (!pools.length) { st.textContent = "Found the token but it has no pools on Solana."; return; }
      pools.sort(function (a, b) { return b.volume24h - a.volume24h; });
      state.topPools = pools;
      renderTopPools();
      selectPool(pools[0].address);
    }).catch(function (err) { st.textContent = "Could not load pools (" + err.message + ")."; });
  }).catch(function (err) { st.textContent = "Search failed (" + err.message + ")."; });
}

/* ------------------------------------------------------------------ */
/* Settings + events + init (browser only)                             */
/* ------------------------------------------------------------------ */
function setSourceBadge() {
  var b = $("data-source-badge");
  if (!b) return;
  if (usingPro()) {
    b.textContent = "Live data: CoinGecko Pro API (Analyst key)";
    b.classList.add("live");
  } else {
    b.textContent = "Live data: GeckoTerminal public API — CoinGecko onchain data, no key";
    b.classList.add("live");
  }
}
function init() {
  setSourceBadge();
  try {
    var saved = localStorage.getItem("cg_api_key");
    if (saved) $("api-key-input").value = saved;
  } catch (e) {}
  $("save-key-btn").addEventListener("click", function () {
    var k = $("api-key-input").value.trim();
    try { if (k) localStorage.setItem("cg_api_key", k); else localStorage.removeItem("cg_api_key"); } catch (e) {}
    setSourceBadge();
    Object.keys(memCache).forEach(function (k2) { delete memCache[k2]; });
    try { Object.keys(localStorage).filter(function (k2) { return k2.indexOf("lp_cache_") === 0; }).forEach(function (k2) { localStorage.removeItem(k2); }); } catch (e) {}
    loadTopPools();
  });
  $("clear-key-btn").addEventListener("click", function () {
    $("api-key-input").value = "";
    try { localStorage.removeItem("cg_api_key"); } catch (e) {}
    setSourceBadge();
    loadTopPools();
  });
  document.querySelectorAll("[data-dex]").forEach(function (chip) {
    chip.addEventListener("click", function () {
      document.querySelectorAll("[data-dex]").forEach(function (c) { c.classList.remove("active"); });
      chip.classList.add("active");
      state.dexFilter = chip.getAttribute("data-dex");
      renderTopPools();
    });
  });
  document.querySelectorAll(".chip.quick").forEach(function (chip) {
    chip.addEventListener("click", function () {
      var mint = chip.getAttribute("data-mint");
      $("search-status").textContent = "Loading pools for " + chip.textContent + "…";
      fetchTokenPools(mint).then(function (pools) {
        pools.sort(function (a, b) { return b.volume24h - a.volume24h; });
        state.topPools = pools;
        renderTopPools();
        if (pools.length) selectPool(pools[0].address);
      }).catch(function (err) { $("search-status").textContent = "Could not load pools (" + err.message + ")."; });
    });
  });
  $("search-btn").addEventListener("click", doSearch);
  $("search-input").addEventListener("keydown", function (e) { if (e.key === "Enter") doSearch(); });
  document.querySelectorAll(".chip.horizon").forEach(function (chip) {
    chip.addEventListener("click", function () {
      document.querySelectorAll(".chip.horizon").forEach(function (c) { c.classList.remove("active"); });
      chip.classList.add("active");
      state.horizonDays = parseInt(chip.getAttribute("data-days"), 10);
      applyHistoryMove();
      renderPlanner();
      renderCompare();
    });
  });
  $("in-fee").addEventListener("change", function () {
    state.feeRate = parseFloat($("in-fee").value) || 0.0025;
    renderPlanner();
    renderCompare();
    renderTopPools();
  });
  $("in-invest").addEventListener("input", function () { renderPlanner(); renderRisks(); });
  $("in-move").addEventListener("input", function () {
    state.movePct = parseFloat($("in-move").value) || 0;
    state.moveFromHistory = false;
    $("move-label").textContent = (state.movePct >= 0 ? "+" : "") + Math.round(state.movePct) + "%";
    $("move-source-note").textContent = "Custom scenario — drag, or use the realised move.";
    renderPlanner();
    renderCompare();
  });
  $("use-history-btn").addEventListener("click", function () {
    applyHistoryMove();
    renderPlanner();
    renderCompare();
  });
  $("connect-btn").addEventListener("click", connectWallet);
  $("disconnect-btn").addEventListener("click", function () {
    state.wallet = null;
    $("wallet-balances").innerHTML = "";
    $("wallet-status").textContent = "Disconnected.";
    $("connect-btn").hidden = false;
    $("disconnect-btn").hidden = true;
  });
  loadTopPools();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
})();
