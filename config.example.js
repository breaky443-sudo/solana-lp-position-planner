// Copy to config.js and fill in. config.js is git-ignored — never commit a key.
// The app also accepts a key pasted into Settings (stored in localStorage).
// With a key, onchain calls go to pro-api.coingecko.com (higher limits);
// without one, the app uses the free GeckoTerminal public API.
window.CG_CONFIG = {
  apiKey: "", // CoinGecko API key (Analyst/Pro) — optional
  solanaRpcUrl: "https://api.mainnet-beta.solana.com"
};
