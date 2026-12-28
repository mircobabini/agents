// Market pricing via any CLI that speaks stock-data.py's contract:
//   <cmd...> --json quote SYMBOL
//   <cmd...> --json options SYMBOL --expiry YYYY-MM-DD --type calls|puts --moneyness all

const INDEX_ALIASES = { SPX: "^SPX", XSP: "^XSP", NDX: "^NDX", RUT: "^RUT", VIX: "^VIX", DJX: "^DJX" };
// Yahoo ids for coins whose plain SYMBOL-USD is taken by another asset.
const CRYPTO_ALIASES = { UNI: "UNI7083-USD", TAO: "TAO22974-USD" };

export function resolveQuoteCommand(deployment, env = process.env) {
  const configured = deployment?.portfolios?.quote_command ?? env.PORTFOLIOS_QUOTE_CMD;
  if (!configured) return null;
  const parts = Array.isArray(configured) ? configured.map(String) : String(configured).trim().split(/\s+/);
  return parts.filter(Boolean).length ? parts.filter(Boolean) : null;
}

export function quoteSymbol(symbol, assetType) {
  if (INDEX_ALIASES[symbol]) return INDEX_ALIASES[symbol];
  if (assetType === "crypto") return CRYPTO_ALIASES[symbol] || (symbol.includes("-") ? symbol : `${symbol}-USD`);
  return symbol.replace(/\.([A-Z])$/, "-$1");
}

// Shared across turns so follow-up questions don't re-price everything.
const sharedCache = new Map();
const MAX_CACHE_ENTRIES = 2000;

export function clearQuoteCache() {
  sharedCache.clear();
}

export function createQuoter({ command, execFileAsync, timeoutMs = 30000, ttlMs }) {
  const ttl = ttlMs ?? (Number(process.env.PORTFOLIOS_QUOTE_TTL_SECONDS ?? 120) * 1000);
  const cache = {
    get(key) {
      const hit = sharedCache.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at > ttl) {
        sharedCache.delete(key);
        return undefined;
      }
      return hit.promise;
    },
    set(key, promise) {
      if (sharedCache.size >= MAX_CACHE_ENTRIES) {
        for (const [k, v] of sharedCache) if (Date.now() - v.at > ttl) sharedCache.delete(k);
        if (sharedCache.size >= MAX_CACHE_ENTRIES) sharedCache.delete(sharedCache.keys().next().value);
      }
      sharedCache.set(key, { at: Date.now(), promise });
    },
    delete(key) {
      sharedCache.delete(key);
    },
  };

  async function run(args) {
    if (!command) throw new Error("No market data source is configured; ask for the fill price.");
    const key = [...command, ...args].join("\u0000");
    if (!cache.get(key)) {
      cache.set(key, (async () => {
        const [bin, ...rest] = command;
        const { stdout } = await execFileAsync(bin, [...rest, "--json", ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
        const text = String(stdout || "").trim();
        if (!text.startsWith("{")) throw new Error(text.slice(0, 200) || "empty quote response");
        // Python's json.dumps emits bare NaN/Infinity for missing chain fields.
        return JSON.parse(text.replace(/:\s*-?(NaN|Infinity)\b/g, ": null"));
      })());
      cache.get(key).catch(() => cache.delete(key));
    }
    return cache.get(key);
  }

  async function stock(symbol, { assetType } = {}) {
    const data = await run(["quote", quoteSymbol(symbol, assetType)]);
    const price = Number(data.price);
    if (!(price > 0)) throw new Error(`No current price for ${symbol}.`);
    return { price, source: "market_last", detail: { price, previous_close: data.previous_close, quoted_at: new Date().toISOString() } };
  }

  async function option({ symbol, expiry, right, strike }, { basis = "mid", action = "buy" } = {}) {
    const data = await run(["options", quoteSymbol(symbol), "--expiry", expiry, "--type", right === "call" ? "calls" : "puts", "--moneyness", "all"]);
    if (data.expiry && data.expiry !== expiry) {
      const near = (data.available_expiries || []).slice(0, 8).join(", ");
      throw new Error(`No ${symbol} options expiring ${expiry}. Nearby expiries: ${near || "none listed"}.`);
    }
    const rows = right === "call" ? data.calls : data.puts;
    const row = (rows || []).find((r) => Math.abs(Number(r.strike) - strike) < 1e-6);
    if (!row) throw new Error(`No ${symbol} ${expiry} ${strike} ${right} in the chain.`);
    const bid = Number(row.bid) || 0;
    const ask = Number(row.ask) || 0;
    const last = Number(row.lastPrice) || 0;
    let price;
    let source;
    if (basis === "natural" && bid > 0 && ask > 0) {
      price = action === "buy" ? ask : bid;
      source = "market_natural";
    } else if (basis !== "last" && bid > 0 && ask > 0) {
      price = (bid + ask) / 2;
      source = "market_mid";
    } else {
      price = last;
      source = "market_last";
    }
    if (!(price >= 0) || (price === 0 && last === 0 && ask === 0)) throw new Error(`No usable price for ${symbol} ${expiry} ${strike} ${right}.`);
    return {
      price: Math.round(price * 100) / 100,
      source,
      spot: data.spot,
      detail: { bid, ask, last, iv: row.impliedVolatility, open_interest: row.openInterest, spot: data.spot, quoted_at: new Date().toISOString() },
    };
  }

  return { enabled: Boolean(command), stock, option };
}
