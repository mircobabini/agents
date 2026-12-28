// Portfolio tracking tools — paper and real positions, per person.
//
// Ownership always comes from the turn context (platform + workspace + user
// id), never from a tool argument, so nobody can write to or read from
// someone else's book by naming them. Reads of other people's portfolios go
// through canView() in lib/store.js.

import path from "path";
import { randomBytes } from "crypto";
import {
  openStore, viewerFromContext, touchOwnerName, listOwnPortfolios, listVisiblePortfolios, matchByName,
  createPortfolio, updatePortfolio, setDefaultPortfolio, findOwners, normalizeLeg, normalizeSymbol,
  insertTrades, listTrades, voidTrades, computePositions, positionKey, round, daysUntil, importPositions, ACCOUNT_TYPES,
  normalizeGroupName, inGroup, getOwnerSettings, setDefaultGroup, adoptLegacyOwner,
} from "./lib/store.js";
import { resolveQuoteCommand, createQuoter } from "./lib/quotes.js";

const MAX_MARKED_POSITIONS = 60;
const QUOTE_CONCURRENCY = 6;

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function resolveDbPath(deployment, env = process.env) {
  if (deployment?.portfolios?.db_path) return deployment.portfolios.db_path;
  if (env.PORTFOLIOS_DB_PATH) return env.PORTFOLIOS_DB_PATH;
  if (deployment?.history?.db_path) return path.join(path.dirname(deployment.history.db_path), "portfolios.db");
  return null;
}

// Share classes of one issuer, rolled together when grouping by underlying.
const ISSUER_ALIASES = { GOOG: "GOOGL", "BRK.A": "BRK.B" };

// Merge per-portfolio views into one list, by exact position or by underlying
// (stock + options + share classes of the same company).
function combineViews(views, { groupBy = "position", limit } = {}) {
  const groups = new Map();
  for (const view of views) {
    for (const row of view.positions) {
      const key = groupBy === "underlying" ? (ISSUER_ALIASES[row.symbol] || row.symbol) : row.position;
      let g = groups.get(key);
      if (!g) {
        g = { [groupBy === "underlying" ? "underlying" : "position"]: key, qty: 0, cost_basis: 0, market_value: 0, unrealized_pnl: 0, fully_marked: true, accounts: [] };
        groups.set(key, g);
      }
      if (groupBy === "position") g.qty += row.qty;
      g.cost_basis += row.cost_basis;
      if (row.market_value == null) g.fully_marked = false;
      else {
        g.market_value += row.market_value;
        g.unrealized_pnl += row.unrealized_pnl;
      }
      if (row.mark != null && groupBy === "position") g.mark = row.mark;
      if (row.basis_note) g.basis_unknown = true;
      g.accounts.push({ portfolio: view.portfolio, ...(groupBy === "underlying" ? { position: row.position } : {}), qty: row.qty, market_value: row.market_value ?? null });
    }
  }
  const rows = [...groups.values()];
  const total = rows.reduce((sum, g) => sum + g.market_value, 0);
  for (const g of rows) {
    if (groupBy === "position") {
      g.qty = round(g.qty, 8);
      if (!g.position.includes(" ") && g.qty) g.avg_price = round(g.cost_basis / g.qty, 4);
    } else {
      delete g.qty;
    }
    g.cost_basis = round(g.cost_basis);
    g.market_value = round(g.market_value);
    g.unrealized_pnl = round(g.unrealized_pnl);
    g.weight_pct = total ? round((g.market_value / total) * 100, 1) : null;
    if (g.fully_marked) delete g.fully_marked;
    if (g.accounts.length === 1) g.account = g.accounts[0].portfolio;
    if (g.accounts.length === 1 && groupBy === "position") delete g.accounts;
  }
  rows.sort((a, b) => b.market_value - a.market_value);
  return { rows: limit ? rows.slice(0, limit) : rows, count: rows.length };
}

function describe(p) {
  if (p.asset_type !== "option") return p.symbol;
  return `${p.symbol} ${p.expiry} ${p.strike}${p.option_right === "call" ? "C" : "P"}`;
}

function portfolioSummary(p) {
  return {
    id: p.id, name: p.name, kind: p.kind, ...(p.account_type ? { account_type: p.account_type } : {}),
    ...(p.groups?.length ? { groups: p.groups } : {}), default: p.is_default, visibility: p.visibility,
  };
}

function groupDirectory(portfolios, defaultGroup) {
  const groups = new Map();
  for (const p of portfolios) {
    for (const g of p.groups) {
      const key = g.toLowerCase();
      if (!groups.has(key)) groups.set(key, { name: g, portfolios: [] });
      groups.get(key).portfolios.push(p.name);
    }
  }
  return [...groups.values()].map((g) => ({ ...g, default: Boolean(defaultGroup && g.name.toLowerCase() === defaultGroup.toLowerCase()) }));
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function parseExecutedAt(value) {
  if (!value) return new Date().toISOString();
  const s = String(value).trim();
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T16:00:00Z` : s);
  if (Number.isNaN(ms)) throw new Error(`Couldn't read executed_at "${value}"; use YYYY-MM-DD or an ISO timestamp.`);
  if (ms > Date.now() + 3600000) throw new Error("executed_at is in the future.");
  return new Date(ms).toISOString();
}

async function markPosition(p, quoter) {
  try {
    if (p.asset_type === "option") {
      const dte = daysUntil(p.expiry);
      if (dte !== null && dte < 0) {
        const spot = (await quoter.stock(p.symbol)).price;
        const intrinsic = p.option_right === "call" ? Math.max(0, spot - p.strike) : Math.max(0, p.strike - spot);
        return { mark: round(intrinsic), mark_source: "expired_intrinsic_estimate", spot, status: "expired — log how it settled (expired worthless, assigned, or exercised)" };
      }
      const q = await quoter.option({ symbol: p.symbol, expiry: p.expiry, right: p.option_right, strike: p.strike });
      return { mark: q.price, mark_source: q.source, spot: q.spot, bid: q.detail.bid, ask: q.detail.ask };
    }
    const q = await quoter.stock(p.symbol, { assetType: p.asset_type });
    return { mark: q.price, mark_source: q.source };
  } catch (error) {
    return { mark: null, mark_error: error.message };
  }
}

async function buildPortfolioView(db, portfolio, viewer, quoter, { symbol, markToMarket, includeClosed }) {
  const trades = listTrades(db, [portfolio.id]);
  const { open, closed, cash_flow: cashFlow, fees } = computePositions(trades);
  const wanted = symbol ? normalizeSymbol(symbol) : null;
  const openPositions = wanted ? open.filter((p) => p.symbol === wanted) : open;
  const shouldMark = markToMarket && quoter.enabled;
  const marks = shouldMark
    ? await mapLimit(openPositions.slice(0, MAX_MARKED_POSITIONS), QUOTE_CONCURRENCY, (p) => markPosition(p, quoter))
    : [];

  let costBasis = 0;
  let marketValue = 0;
  let unrealized = 0;
  let allMarked = shouldMark;
  const positions = openPositions.map((p, i) => {
    const m = marks[i] || {};
    const basis = p.avg_price * p.qty * p.multiplier;
    costBasis += basis;
    const row = {
      position: describe(p), symbol: p.symbol, asset_type: p.asset_type, qty: p.qty, side: p.qty > 0 ? "long" : "short",
      avg_price: p.avg_price, cost_basis: round(basis), opened_at: p.opened_at?.slice(0, 10),
      ...(p.asset_type === "option" ? { dte: daysUntil(p.expiry) } : {}),
      ...(p.strategies.length ? { strategies: p.strategies } : {}),
      ...(p.basis_unknown ? { basis_note: `cost basis unknown; avg_price is the value when tracking started (${p.opened_at?.slice(0, 10)}), so P&L is since then` } : {}),
    };
    if (m.mark != null) {
      const value = m.mark * p.qty * p.multiplier;
      marketValue += value;
      unrealized += value - basis;
      Object.assign(row, {
        mark: m.mark, mark_source: m.mark_source, market_value: round(value), unrealized_pnl: round(value - basis),
        unrealized_pct: basis ? round(((value - basis) / Math.abs(basis)) * 100, 1) : null,
        ...(m.spot != null ? { underlying_spot: m.spot } : {}),
        ...(m.status ? { status: m.status } : {}),
      });
    } else {
      allMarked = false;
      if (m.mark_error) row.mark_error = m.mark_error;
    }
    return row;
  });

  const realized = (wanted ? [...open, ...closed].filter((p) => p.symbol === wanted) : [...open, ...closed])
    .reduce((sum, p) => sum + p.realized_pnl, 0);
  const totals = {
    cost_basis: round(costBasis),
    realized_pnl: round(realized),
    fees: round(fees),
    ...(shouldMark ? { market_value: round(marketValue), unrealized_pnl: round(unrealized), all_positions_marked: allMarked } : {}),
  };
  if (portfolio.starting_cash != null && !wanted) {
    const cash = portfolio.starting_cash + cashFlow - fees;
    totals.starting_cash = portfolio.starting_cash;
    totals.cash = round(cash);
    if (shouldMark && allMarked) totals.equity = round(cash + marketValue);
  }

  return {
    portfolio: portfolio.name,
    kind: portfolio.kind,
    ...(portfolio.account_type ? { account_type: portfolio.account_type } : {}),
    ...(portfolio.notes ? { notes: portfolio.notes } : {}),
    owner: portfolio.owner_key === viewer.key ? "you" : portfolio.owner_name,
    visibility: portfolio.visibility,
    as_of: new Date().toISOString(),
    positions,
    ...(includeClosed ? { closed_positions: closed.map((p) => ({ position: describe(p), realized_pnl: p.realized_pnl })) } : {}),
    totals,
    ...(markToMarket && !quoter.enabled ? { note: "No market data source configured; positions are not marked to market." } : {}),
  };
}

export default function buildPortfolioTools(api) {
  const { tool, z, context, deployment, Database, execFileAsync } = api;
  const dbPath = resolveDbPath(deployment);
  const viewer = viewerFromContext(context, { linkPeople: deployment?.portfolios?.link_people === true });
  if (!dbPath || !Database) return {};

  const quoter = createQuoter({ command: resolveQuoteCommand(deployment), execFileAsync });
  const db = () => {
    const handle = openStore({ Database, dbPath });
    if (viewer) {
      adoptLegacyOwner(handle, viewer);
      touchOwnerName(handle, viewer);
    }
    return handle;
  };
  const noViewer = { error: "I can't tell who is asking, so portfolio tools are unavailable in this conversation." };

  // Own portfolios or ones the owner opened to this viewer.
  function scopedPortfolios(handle, { owner, portfolio }) {
    let pool;
    if (owner) {
      const owners = findOwners(handle, viewer, owner);
      const keys = new Set(owners.map((o) => o.owner_key));
      pool = listVisiblePortfolios(handle, viewer).filter((p) => keys.has(p.owner_key));
      if (!pool.length) return { error: `No portfolios for "${owner}" are visible to you. Their owner has to share them first.` };
    } else {
      pool = listOwnPortfolios(handle, viewer);
      if (!pool.length) return { error: "You don't have any portfolios yet. Log a trade (paper or real) to start one." };
    }
    if (!portfolio) return { portfolios: pool };
    const { match, candidates } = matchByName(pool, portfolio);
    if (!match) return { error: `No single portfolio matches "${portfolio}".`, options: candidates.map((p) => p.name) };
    return { portfolios: [match] };
  }

  function resolveOwnTarget(handle, { portfolio, kind }) {
    const own = listOwnPortfolios(handle, viewer);
    if (portfolio) {
      const { match, candidates } = matchByName(own, portfolio);
      if (!match) return { error: `You don't have a portfolio called "${portfolio}".`, your_portfolios: candidates.map((p) => p.name) };
      if (kind && match.kind !== kind) return { error: `"${match.name}" is a ${match.kind} portfolio but this trade was described as ${kind}.` };
      return { portfolio: match };
    }
    const pool = kind ? own.filter((p) => p.kind === kind) : own;
    const chosen = pool.find((p) => p.is_default) || pool[0];
    if (chosen) return { portfolio: chosen };
    if (!kind) {
      return own.length
        ? { error: "Ask which portfolio this belongs in.", your_portfolios: own.map((p) => p.name) }
        : { error: "Ask whether this is a paper trade or a real one before logging it." };
    }
    const baseName = kind === "paper" ? "Paper" : "Real";
    const taken = new Set(listOwnPortfolios(handle, viewer, { includeArchived: true }).map((p) => p.name.toLowerCase()));
    let name = baseName;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${baseName} ${n}`;
    return { portfolio: createPortfolio(handle, viewer, { name, kind }), created: true };
  }

  const legSchema = z.object({
    action: z.enum(["buy", "sell"]).describe("buy or sell. Selling an option you don't hold opens a short (sell to open); buying it back closes it."),
    asset_type: z.enum(["stock", "etf", "option", "crypto", "fund", "other"]).optional().describe("Defaults to option when strike/expiry are given, else stock."),
    symbol: z.string().min(1).max(15).describe("Ticker, or the option's underlying (e.g. NFLX, SPY, SPX, BTC-USD)."),
    quantity: z.number().positive().describe("Shares, or number of option contracts."),
    price: z.number().min(0).optional().describe("Per-share or per-contract-share fill price (option premium as quoted, e.g. 1.42). Omit to use the current market price."),
    option_right: z.enum(["call", "put"]).optional(),
    strike: z.number().positive().optional(),
    expiry: z.string().optional().describe("Option expiry YYYY-MM-DD."),
    multiplier: z.number().positive().optional().describe("Contract multiplier; defaults to 100 for options."),
    fees: z.number().min(0).optional(),
  });

  return {
    portfolio_log_trade: tool({
      description:
        "Record a trade in the CURRENT USER's own portfolio (paper or real) — e.g. 'paper buy 100 NFLX at the current price', 'sold 2 TSLA Nov 20 450 calls for 6.10', or a multi-leg spread. Always logs for the person talking to you; you cannot log for anyone else. Omit price to fill at the current market price (option mid by default). Gather what you can (expiry, strike, fill price, paper vs real, which portfolio) but log once you have the essentials; a missing price is fine. If the user has no portfolio yet, pass kind and one is created.",
      inputSchema: z.object({
        legs: z.array(legSchema).min(1).max(8).describe("One leg per instrument. Spreads/combos = multiple legs logged as one strategy."),
        kind: z.enum(["paper", "real"]).optional().describe("paper or real, when the user said so."),
        portfolio: z.string().optional().describe("Portfolio name if the user named one; otherwise their default for that kind."),
        price_basis: z.enum(["mid", "natural", "last"]).optional().describe("How to price legs without an explicit price: mid (default), natural (buy at ask/sell at bid), or last."),
        executed_at: z.string().optional().describe("When the trade happened (YYYY-MM-DD or ISO). Defaults to now. Backdated trades need an explicit price."),
        strategy_label: z.string().max(80).optional().describe("Short label, e.g. 'SPY bull put spread' or 'NVDA covered call'."),
        note: z.string().max(1000).optional().describe("Thesis, plan, exit rules, or anything else worth remembering."),
        raw_text: z.string().max(1000).optional().describe("The user's own words for this trade."),
      }),
      execute: async (input) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const target = resolveOwnTarget(handle, input);
          if (target.error) return target;
          const executedAt = parseExecutedAt(input.executed_at);
          const backdated = executedAt.slice(0, 10) !== todayIso();
          const legs = [];
          for (const raw of input.legs) {
            const leg = normalizeLeg(raw);
            leg.fees = raw.fees;
            if (raw.price != null) {
              leg.price = raw.price;
              leg.price_source = "user";
            } else {
              if (backdated) return { error: `No price given for the backdated ${describe(leg)} leg; ask what it filled at.` };
              const q = leg.asset_type === "option"
                ? await quoter.option({ symbol: leg.symbol, expiry: leg.expiry, right: leg.option_right, strike: leg.strike }, { basis: input.price_basis, action: leg.action })
                : await quoter.stock(leg.symbol, { assetType: leg.asset_type });
              leg.price = q.price;
              leg.price_source = q.source;
              leg.quote_detail = q.detail;
            }
            legs.push(leg);
          }

          const before = computePositions(listTrades(handle, [target.portfolio.id]));
          const priorQty = new Map(before.open.map((p) => [p.key, p.qty]));
          const strategyId = legs.length > 1 || input.strategy_label ? `s_${Date.now().toString(36)}${randomBytes(3).toString("hex")}` : null;
          const ids = insertTrades(handle, target.portfolio, legs, {
            strategyId, strategyLabel: input.strategy_label, executedAt, note: input.note, rawText: input.raw_text,
            loggedBy: viewer.userId, channelId: viewer.channelId,
          });
          const after = computePositions(listTrades(handle, [target.portfolio.id]));
          const touched = new Set(legs.map(positionKey));

          const warnings = [];
          for (const leg of legs) {
            const prior = priorQty.get(positionKey(leg)) || 0;
            if (leg.action === "sell" && prior <= 0 && leg.asset_type !== "option") {
              warnings.push(`${describe(leg)}: no shares were held, so this is recorded as a short. If they meant closing a position from another portfolio, void and re-log.`);
            }
            if (leg.action === "buy" && prior < 0) warnings.push(`${describe(leg)}: this buy closes (part of) a short position.`);
          }
          const net = legs.reduce((sum, l) => sum + (l.action === "sell" ? 1 : -1) * l.price * l.quantity * l.multiplier, 0);

          return {
            logged: legs.map((l, i) => ({ trade_id: ids[i], action: l.action, position: describe(l), quantity: l.quantity, price: l.price, price_source: l.price_source, ...(l.quote_detail?.spot ? { underlying_spot: l.quote_detail.spot } : {}) })),
            portfolio: portfolioSummary(target.portfolio),
            ...(target.created ? { created_portfolio: `New ${target.portfolio.kind} portfolio "${target.portfolio.name}" (private).` } : {}),
            ...(strategyId ? { strategy_id: strategyId } : {}),
            net_cash: { amount: round(Math.abs(net)), direction: net >= 0 ? "credit" : "debit" },
            executed_at: executedAt,
            resulting_positions: [...after.open, ...after.closed]
              .filter((p) => touched.has(p.key))
              .map((p) => ({ position: describe(p), qty: p.qty, avg_price: p.avg_price, realized_pnl: p.realized_pnl })),
            ...(warnings.length ? { warnings } : {}),
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_import_positions: tool({
      description:
        "Load the CURRENT USER's existing holdings into one of their portfolios in bulk — e.g. from a broker or exchange screenshot or statement they shared. Each row is a current position (negative quantity for shorts, like a sold put). Use avg_cost when the source shows cost basis / price paid; leave it out when it doesn't (e.g. a crypto balance) and the current market price is recorded with the basis marked unknown. Read every row back to the user before importing if anything was hard to read. One call per account.",
      inputSchema: z.object({
        portfolio: z.string().max(60).describe("Portfolio name; created if the user doesn't have it (e.g. 'Schwab IRA', 'Coinbase')."),
        kind: z.enum(["paper", "real"]),
        account_type: z.enum(ACCOUNT_TYPES).optional().describe("taxable, traditional_ira, roth_ira, 401k, hsa, trust, other — ask if unclear; it matters for tax."),
        mode: z.enum(["new", "add", "replace"]).optional().describe("new (default): portfolio must be empty. add: append. replace: void its current trades and start over from these holdings — use when they share a fresh statement."),
        as_of: z.string().optional().describe("Date the holdings snapshot is from (YYYY-MM-DD). Defaults to today."),
        positions: z.array(z.object({
          symbol: z.string().min(1).max(15).describe("Ticker, coin symbol (ETH, BTC), or option underlying."),
          asset_type: z.enum(["stock", "etf", "option", "crypto", "fund", "other"]).optional(),
          quantity: z.number().describe("Shares, coins, or contracts. Negative = short (e.g. -5 for five sold puts)."),
          avg_cost: z.number().min(0).optional().describe("Average cost per share/coin, or per-share option premium paid/received."),
          option_right: z.enum(["call", "put"]).optional(),
          strike: z.number().positive().optional(),
          expiry: z.string().optional().describe("YYYY-MM-DD"),
          note: z.string().max(300).optional().describe("e.g. '49% staked'."),
        })).min(1).max(100),
        note: z.string().max(500).optional(),
      }),
      execute: async (input) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const asOf = parseExecutedAt(input.as_of);
          const own = listOwnPortfolios(handle, viewer);
          let { match: portfolio } = matchByName(own, input.portfolio);
          if (portfolio && portfolio.name.toLowerCase() !== input.portfolio.trim().toLowerCase()) portfolio = null;
          let created = false;
          if (!portfolio) {
            portfolio = createPortfolio(handle, viewer, { name: input.portfolio, kind: input.kind, accountType: input.account_type });
            created = true;
          }
          if (portfolio.kind !== input.kind) return { error: `"${portfolio.name}" is a ${portfolio.kind} portfolio.` };

          const rows = [];
          const unpriced = [];
          for (const row of input.positions) {
            const leg = normalizeLeg({ ...row, action: "buy", quantity: Math.abs(row.quantity) || 1 });
            if (row.avg_cost != null) {
              rows.push(row);
              continue;
            }
            try {
              const q = leg.asset_type === "option"
                ? await quoter.option({ symbol: leg.symbol, expiry: leg.expiry, right: leg.option_right, strike: leg.strike })
                : await quoter.stock(leg.symbol, { assetType: leg.asset_type });
              rows.push({ ...row, snapshot_price: q.price });
            } catch (error) {
              unpriced.push(`${describe(leg)}: ${error.message}`);
            }
          }
          if (unpriced.length) return { error: "Some positions have no cost basis and no market price; ask for their cost or value.", positions: unpriced };

          const result = importPositions(handle, portfolio, rows, {
            asOf, mode: input.mode || "new", note: input.note, loggedBy: viewer.userId, channelId: viewer.channelId,
          });
          const { open } = computePositions(listTrades(handle, [portfolio.id]));
          return {
            portfolio: portfolioSummary(portfolio),
            ...(created ? { created_portfolio: `New ${portfolio.kind} portfolio "${portfolio.name}" (private).` } : {}),
            imported: result.legs.length,
            ...(result.voided ? { voided_previous_trades: result.voided } : {}),
            basis_unknown: result.legs.filter((l) => l.price_source === "snapshot").map(describe),
            open_positions: open.length,
            cost_basis_total: round(open.reduce((sum, p) => sum + p.avg_price * p.qty * p.multiplier, 0)),
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_view: tool({
      description:
        "Show positions with mark-to-market P&L. With no owner, shows the CURRENT USER's own portfolios. For questions across accounts ('my biggest holdings', 'how much NVDA do I own in total', 'my overall allocation') set combine=true — the tool does the adding up, so never sum positions across accounts yourself. Scope: an unqualified 'my holdings' = combine with no portfolio/group/kind, which uses the user's default group (or all real portfolios if they have none); a named account = portfolio; a named set = group; 'retirement accounts' = account_type; 'including paper' or 'everything' = kind all. The response's scope says which accounts were included — tell the user, briefly. Pass owner only when someone asks about another person's portfolio — it returns data only if that person made it public or shared it with this user or channel; otherwise report that it isn't shared. Never fill in someone else's holdings from memory or chat history.",
      inputSchema: z.object({
        portfolio: z.string().optional().describe("Portfolio name; omit for all."),
        owner: z.string().optional().describe("Another person's name or user id. Omit for the current user's own portfolios."),
        group: z.string().optional().describe("One of the user's portfolio groups (see portfolio_directory)."),
        account_type: z.enum(ACCOUNT_TYPES).optional().describe("Only portfolios of this account type."),
        kind: z.enum(["paper", "real", "all"]).optional().describe("Filter by kind. 'all' includes everything."),
        symbol: z.string().optional().describe("Only positions in this symbol (including options on it)."),
        combine: z.boolean().optional().describe("Merge all selected portfolios into one consolidated list sorted by market value, with per-account breakdown and weights."),
        group_by: z.enum(["position", "underlying"]).optional().describe("With combine: position (default) keeps each stock/option line separate; underlying rolls options and share classes (GOOG+GOOGL) into one company exposure."),
        limit: z.number().int().min(1).max(100).optional().describe("With combine: return only the top N rows (e.g. 10 biggest holdings)."),
        mark_to_market: z.boolean().optional().describe("Fetch current prices (default true)."),
        include_closed: z.boolean().optional().describe("Also list closed positions with realized P&L."),
      }),
      execute: async ({ portfolio, owner, group, account_type: accountType, kind, symbol, combine = false, group_by: groupBy, limit, mark_to_market: markToMarket = true, include_closed: includeClosed = false }) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const scope = scopedPortfolios(handle, { owner, portfolio });
          if (scope.error) return scope;
          let selected = scope.portfolios;
          let source = portfolio ? `portfolio "${selected[0].name}"` : owner ? `portfolios shared by ${owner}` : "all your portfolios";
          if (group) {
            if (owner) return { error: "Groups are the owner's own; use portfolio names when viewing someone else's." };
            selected = selected.filter((p) => inGroup(p, group));
            if (!selected.length) return { error: `You have no group called "${group}".`, your_groups: groupDirectory(scope.portfolios).map((g) => g.name) };
            source = `group "${selected[0].groups.find((g) => g.toLowerCase() === group.trim().toLowerCase())}"`;
          }
          const defaultGroup = !owner && combine && !portfolio && !group && !kind && !accountType ? getOwnerSettings(handle, viewer.key).default_group : null;
          if (defaultGroup) {
            const members = selected.filter((p) => inGroup(p, defaultGroup));
            if (members.length) {
              selected = members;
              source = `default group "${defaultGroup}"`;
            }
          }
          if (accountType) {
            selected = selected.filter((p) => p.account_type === accountType);
            source += `, ${accountType} accounts`;
          }
          const effectiveKind = kind || (combine && !portfolio && !group && !source.startsWith("default group") && selected.some((p) => p.kind === "real") ? "real" : "all");
          if (effectiveKind !== "all") {
            selected = selected.filter((p) => p.kind === effectiveKind);
            source += `, ${effectiveKind} only`;
          }
          if (!selected.length) return { error: "No portfolios match that scope.", your_portfolios: scope.portfolios.map((p) => p.name) };
          const included = new Set(selected.map((p) => p.id));
          const scopeInfo = { source, included: selected.map((p) => p.name), excluded: scope.portfolios.filter((p) => !included.has(p.id)).map((p) => p.name) };
          const views = [];
          for (const p of selected) views.push(await buildPortfolioView(handle, p, viewer, quoter, { symbol, markToMarket, includeClosed: includeClosed && !combine }));
          if (!combine) return { scope: scopeInfo, portfolios: views };

          const { rows, count } = combineViews(views, { groupBy, limit });
          const sum = (field) => round(views.reduce((acc, v) => acc + (v.totals[field] || 0), 0));
          const totals = { cost_basis: sum("cost_basis"), realized_pnl: sum("realized_pnl") };
          if (views.every((v) => v.totals.market_value != null)) {
            totals.market_value = sum("market_value");
            totals.unrealized_pnl = sum("unrealized_pnl");
            totals.all_positions_marked = views.every((v) => v.totals.all_positions_marked);
          }
          if (views.some((v) => v.totals.cash != null)) totals.cash_tracked_accounts = sum("cash");
          return {
            combined: true,
            as_of: new Date().toISOString(),
            scope: scopeInfo,
            group_by: groupBy || "position",
            accounts: views.map((v) => ({ portfolio: v.portfolio, kind: v.kind, ...(v.account_type ? { account_type: v.account_type } : {}), market_value: v.totals.market_value ?? null, cost_basis: v.totals.cost_basis })),
            totals,
            [groupBy === "underlying" ? "holdings_by_underlying" : "holdings"]: rows,
            ...(limit && count > rows.length ? { showing: `top ${rows.length} of ${count}` } : {}),
            ...(rows.some((r) => r.basis_unknown) ? { basis_note: "Rows flagged basis_unknown have P&L measured from when tracking started, not from the original purchase." } : {}),
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_holdings_check: tool({
      description:
        "Quick, private check of whether the CURRENT USER holds any of these symbols (stock or options), plus the list of everything else they hold. Use it whenever the user mentions a ticker so you can factor in their position. Unless they ask about their position, only say that they appear to hold it (the ledger may be out of date), not quantity, cost basis, P&L, or accounts. Only ever checks the person talking to you.",
      inputSchema: z.object({
        symbols: z.array(z.string().min(1).max(15)).min(1).max(20),
      }),
      execute: async ({ symbols }) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const own = listOwnPortfolios(handle, viewer);
          if (!own.length) return { has_portfolios: false };
          const wanted = symbols.map(normalizeSymbol);
          const bySymbol = new Map(wanted.map((s) => [s, []]));
          const others = new Set();
          for (const p of own) {
            for (const pos of computePositions(listTrades(handle, [p.id])).open) {
              const entry = { portfolio: p.name, kind: p.kind, position: describe(pos), qty: pos.qty, avg_price: pos.avg_price, ...(pos.asset_type === "option" ? { dte: daysUntil(pos.expiry) } : {}) };
              if (bySymbol.has(pos.symbol)) bySymbol.get(pos.symbol).push(entry);
              else others.add(pos.symbol);
            }
          }
          return {
            has_portfolios: true,
            held: Object.fromEntries([...bySymbol].filter(([, v]) => v.length)),
            not_held: [...bySymbol].filter(([, v]) => !v.length).map(([k]) => k),
            other_holdings: [...others].sort(),
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_trades: tool({
      description:
        "List the trade ledger (with trade ids and strategy ids) for the CURRENT USER's portfolios, newest first — use before voiding or correcting a trade. owner works like portfolio_view: only shared portfolios are readable.",
      inputSchema: z.object({
        portfolio: z.string().optional(),
        owner: z.string().optional(),
        symbol: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        include_voided: z.boolean().optional(),
      }),
      execute: async ({ portfolio, owner, symbol, limit = 20, include_voided: includeVoided = false }) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const scope = scopedPortfolios(handle, { owner, portfolio });
          if (scope.error) return scope;
          const names = new Map(scope.portfolios.map((p) => [p.id, p.name]));
          const trades = listTrades(handle, [...names.keys()], { symbol, includeVoided, limit });
          return {
            trades: trades.map((t) => ({
              trade_id: t.id, portfolio: names.get(t.portfolio_id), executed_at: t.executed_at, action: t.action,
              position: describe(t), quantity: t.quantity, price: t.price, price_source: t.price_source,
              ...(t.strategy_id ? { strategy_id: t.strategy_id, strategy: t.strategy_label } : {}),
              ...(t.note ? { note: t.note } : {}),
              ...(t.voided_at ? { voided: t.void_reason || true } : {}),
            })),
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_void_trade: tool({
      description:
        "Undo/void trades in the CURRENT USER's own portfolios (mistakes, duplicates, or to correct a trade: void then re-log). Pass trade_ids, or strategy_id to void every leg of a strategy. Voided trades stay in the ledger but drop out of positions.",
      inputSchema: z.object({
        trade_ids: z.array(z.number().int().positive()).max(20).optional(),
        strategy_id: z.string().optional(),
        reason: z.string().max(300).optional(),
      }),
      execute: async ({ trade_ids: tradeIds = [], strategy_id: strategyId, reason }) => {
        if (!viewer) return noViewer;
        if (!tradeIds.length && !strategyId) return { error: "Pass trade_ids or strategy_id (see portfolio_trades)." };
        try {
          const voided = voidTrades(db(), viewer, { tradeIds, strategyId, reason });
          if (!voided.length) return { error: "No matching active trades in your portfolios." };
          return { voided: voided.map((t) => ({ trade_id: t.id, position: describe(t), action: t.action, quantity: t.quantity, price: t.price })) };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_manage: tool({
      description:
        "Manage the CURRENT USER's own portfolios: create, rename, set_default, set_account_type (taxable / IRA / Roth / 401k ...), set_notes, add_to_group / remove_from_group (named sets of accounts, e.g. 'Household'), set_default_group (what an unqualified 'my holdings' covers; no portfolio needed), set_visibility (private/public within this workspace), share_with_user / unshare_user (by user id, e.g. U0123ABC from an @mention), share_with_this_channel / unshare_this_channel (anyone asking in the current channel can see it), set_starting_cash (enables cash tracking), archive. Portfolios are private unless the owner changes it — only change visibility or sharing when the owner explicitly asks.",
      inputSchema: z.object({
        action: z.enum(["create", "rename", "set_default", "set_visibility", "share_with_user", "unshare_user", "share_with_this_channel", "unshare_this_channel", "set_starting_cash", "set_account_type", "set_notes", "add_to_group", "remove_from_group", "set_default_group", "archive"]),
        portfolio: z.string().optional().describe("Existing portfolio name (not needed for create)."),
        name: z.string().max(60).optional().describe("New name, for create or rename."),
        kind: z.enum(["paper", "real"]).optional().describe("For create."),
        visibility: z.enum(["private", "public"]).optional(),
        user_id: z.string().optional().describe("Platform user id for share_with_user/unshare_user."),
        starting_cash: z.number().min(0).nullable().optional().describe("For create or set_starting_cash; null turns cash tracking off."),
        account_type: z.enum(ACCOUNT_TYPES).optional().describe("For create or set_account_type: taxable, traditional_ira, roth_ira, 401k, hsa, trust, other. Matters for tax-aware discussion (e.g. loss harvesting only in taxable)."),
        notes: z.string().max(1000).optional().describe("For create or set_notes, e.g. 'Spouse IRA'."),
        group: z.string().max(40).nullable().optional().describe("For add_to_group / remove_from_group / set_default_group (null clears the default)."),
      }),
      execute: async (input) => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          if (input.action === "create") {
            if (!input.name || !input.kind) return { error: "create needs name and kind (paper or real)." };
            const created = createPortfolio(handle, viewer, { name: input.name, kind: input.kind, visibility: input.visibility || "private", startingCash: input.starting_cash ?? null, notes: input.notes, accountType: input.account_type });
            return { created: portfolioSummary(created) };
          }
          const own = listOwnPortfolios(handle, viewer);
          if (input.action === "set_default_group") {
            if (input.group == null) {
              setDefaultGroup(handle, viewer.key, null);
              return { default_group: null };
            }
            const name = normalizeGroupName(input.group);
            const members = own.filter((p) => inGroup(p, name));
            if (!members.length) return { error: `No portfolios are in "${name}" yet; add some with add_to_group first.` };
            const canonical = members[0].groups.find((g) => g.toLowerCase() === name.toLowerCase());
            setDefaultGroup(handle, viewer.key, canonical);
            return { default_group: canonical, portfolios: members.map((p) => p.name) };
          }
          const { match } = input.portfolio ? matchByName(own, input.portfolio) : { match: own.length === 1 ? own[0] : null };
          if (!match) return { error: input.portfolio ? `You don't have a portfolio called "${input.portfolio}".` : "Which portfolio?", your_portfolios: own.map((p) => p.name) };
          let updated;
          switch (input.action) {
            case "rename":
              if (!input.name) return { error: "rename needs name." };
              if (own.some((p) => p.id !== match.id && p.name.toLowerCase() === input.name.trim().toLowerCase())) return { error: `You already have "${input.name}".` };
              updated = updatePortfolio(handle, match, { name: input.name.trim() });
              break;
            case "set_default":
              updated = setDefaultPortfolio(handle, viewer, match);
              break;
            case "set_visibility":
              if (!input.visibility) return { error: "set_visibility needs visibility." };
              updated = updatePortfolio(handle, match, { visibility: input.visibility });
              break;
            case "share_with_user":
            case "unshare_user": {
              const uid = String(input.user_id || "").trim().replace(/^<@|>$/g, "");
              if (!/^[A-Za-z0-9_-]{2,40}$/.test(uid)) return { error: "Need the person's user id (from their @mention)." };
              const users = new Set(match.shared_users);
              if (input.action === "share_with_user") users.add(uid);
              else users.delete(uid);
              updated = updatePortfolio(handle, match, { shared_users: [...users] });
              break;
            }
            case "share_with_this_channel":
            case "unshare_this_channel": {
              if (!viewer.channelId) return { error: "No channel in this conversation." };
              const channels = new Set(match.shared_channels);
              if (input.action === "share_with_this_channel") channels.add(viewer.channelId);
              else channels.delete(viewer.channelId);
              updated = updatePortfolio(handle, match, { shared_channels: [...channels] });
              break;
            }
            case "set_starting_cash":
              if (input.starting_cash === undefined) return { error: "set_starting_cash needs starting_cash (or null to stop tracking cash)." };
              updated = updatePortfolio(handle, match, { starting_cash: input.starting_cash });
              break;
            case "set_account_type":
              if (!input.account_type) return { error: "set_account_type needs account_type." };
              updated = updatePortfolio(handle, match, { account_type: input.account_type });
              break;
            case "add_to_group":
            case "remove_from_group": {
              if (!input.group) return { error: `${input.action} needs group.` };
              const name = normalizeGroupName(input.group);
              const existing = own.flatMap((p) => p.groups).find((g) => g.toLowerCase() === name.toLowerCase()) || name;
              const groups = match.groups.filter((g) => g.toLowerCase() !== name.toLowerCase());
              if (input.action === "add_to_group") groups.push(existing);
              updated = updatePortfolio(handle, match, { groups });
              break;
            }
            case "set_notes":
              updated = updatePortfolio(handle, match, { notes: input.notes ?? null });
              break;
            case "archive":
              updated = updatePortfolio(handle, match, { archived_at: new Date().toISOString() });
              break;
            default:
              return { error: `Unknown action ${input.action}.` };
          }
          return {
            updated: {
              ...portfolioSummary(updated),
              shared_with_users: updated.shared_users,
              shared_in_this_channel: Boolean(viewer.channelId && updated.shared_channels.includes(viewer.channelId)),
              shared_channel_count: updated.shared_channels.length,
              ...(updated.visibility === "public" ? { public_in_workspace: updated.workspace } : {}),
              starting_cash: updated.starting_cash,
              ...(updated.notes ? { notes: updated.notes } : {}),
              groups: updated.groups,
              archived: Boolean(updated.archived_at),
            },
          };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),

    portfolio_directory: tool({
      description:
        "List the CURRENT USER's portfolios (with account type, groups, visibility and sharing settings), their groups and default group, and any other people's portfolios that are visible to them here (public, or shared with them or this channel). No positions — use portfolio_view for those.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!viewer) return noViewer;
        try {
          const handle = db();
          const own = listOwnPortfolios(handle, viewer).map((p) => ({
            ...portfolioSummary(p),
            shared_with_users: p.shared_users,
            shared_in_this_channel: Boolean(viewer.channelId && p.shared_channels.includes(viewer.channelId)),
            shared_channel_count: p.shared_channels.length,
            cash_tracked: p.starting_cash != null,
            open_positions: computePositions(listTrades(handle, [p.id])).open.length,
          }));
          const others = listVisiblePortfolios(handle, viewer)
            .filter((p) => p.owner_key !== viewer.key)
            .map((p) => ({
              owner: p.owner_name, name: p.name, kind: p.kind,
              visible_because: p.visibility === "public" ? "public" : p.shared_users.includes(viewer.userId) ? "shared with you" : "shared in this channel",
            }));
          const ownRaw = listOwnPortfolios(handle, viewer);
          const defaultGroup = getOwnerSettings(handle, viewer.key).default_group;
          return { yours: own, groups: groupDirectory(ownRaw, defaultGroup), default_group: defaultGroup, visible_to_you: others };
        } catch (error) {
          return { error: error.message };
        }
      },
    }),
  };
}
