import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createRequire } from "module";
import buildPortfolioTools from "../gateway/portfolios.js";
import { closeStore, computePositions } from "../gateway/lib/store.js";
import { clearQuoteCache } from "../gateway/lib/quotes.js";

const require = createRequire(new URL("../../gateway/package.json", import.meta.url));
const Database = require("better-sqlite3");
const { z } = require("zod");

const tool = (def) => def;
const dirs = [];

function setup({ quotes = {}, linkPeople = false } = {}) {
  clearQuoteCache();
  const dir = mkdtempSync(path.join(tmpdir(), "portfolios-"));
  dirs.push(dir);
  const dbPath = path.join(dir, "portfolios.db");
  const execFileAsync = async (_bin, args) => {
    const [, sub, sym] = args;
    const key = sub === "quote" ? sym : `${sym}|${args[args.indexOf("--expiry") + 1]}|${args[args.indexOf("--type") + 1]}`;
    if (!(key in quotes)) throw new Error(`no fixture for ${key}`);
    const raw = quotes[key];
    return { stdout: typeof raw === "string" ? raw : JSON.stringify(raw) };
  };
  const deployment = { portfolios: { db_path: dbPath, quote_command: ["fake-quotes"], link_people: linkPeople } };
  const as = (userId, extra = {}) => buildPortfolioTools({
    tool, z, Database, execFileAsync, deployment,
    context: { platform: "slack", workspace: extra.workspace || "ig", userId, userName: extra.userName || userId, channelId: extra.channelId || "C1", personId: extra.personId },
  });
  return { dbPath, as };
}

test.after(() => {
  for (const dir of dirs) {
    closeStore(path.join(dir, "portfolios.db"));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper buy at current price auto-creates a private paper portfolio", async () => {
  const { as } = setup({ quotes: { NFLX: { price: 68.69 } } });
  const frank = as("UFRANK", { userName: "Frank Sanders" });
  const res = await frank.portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "nflx", quantity: 100 }] });
  assert.equal(res.error, undefined, JSON.stringify(res));
  assert.match(res.created_portfolio, /Paper/);
  assert.equal(res.logged[0].price, 68.69);
  assert.equal(res.logged[0].price_source, "market_last");
  assert.equal(res.portfolio.visibility, "private");
});

test("logging with no portfolio and no kind asks paper vs real", async () => {
  const { as } = setup();
  const res = await as("UNEW").portfolio_log_trade.execute({ legs: [{ action: "buy", symbol: "AAPL", quantity: 1, price: 200 }] });
  assert.match(res.error, /paper trade or a real one/);
});

test("option spread at mid, marked to market, and private from other users", async () => {
  const chain = (puts, spot = 780) => ({ expiry: "2099-11-06", spot, available_expiries: ["2099-11-06"], puts });
  const quotes = {
    "SPY|2099-11-06|puts": chain([{ strike: 700, bid: 1.0, ask: 1.2, lastPrice: 1.1 }, { strike: 725, bid: 2.5, ask: 2.7, lastPrice: 2.6 }]),
  };
  const { as } = setup({ quotes });
  const frank = as("UFRANK", { userName: "Frank Sanders" });
  const logged = await frank.portfolio_log_trade.execute({
    kind: "paper",
    strategy_label: "SPY bull put spread",
    legs: [
      { action: "buy", symbol: "SPY", quantity: 1, option_right: "put", strike: 700, expiry: "2099-11-06" },
      { action: "sell", symbol: "SPY", quantity: 1, option_right: "put", strike: 725, expiry: "2099-11-06" },
    ],
  });
  assert.equal(logged.error, undefined, JSON.stringify(logged));
  assert.deepEqual(logged.net_cash, { amount: 150, direction: "credit" });
  assert.ok(logged.strategy_id);

  const view = await frank.portfolio_view.execute({});
  const [p] = view.portfolios;
  assert.equal(p.positions.length, 2);
  assert.equal(p.totals.unrealized_pnl, 0);

  const chris = as("UCHRIS", { userName: "Chris" });
  const peek = await chris.portfolio_view.execute({ owner: "frank" });
  assert.match(peek.error, /not visible|No portfolios/);
  const check = await chris.portfolio_holdings_check.execute({ symbols: ["SPY"] });
  assert.equal(check.has_portfolios, false);
  const dir = await chris.portfolio_directory.execute({});
  assert.equal(dir.visible_to_you.length, 0);
});

test("sharing: user, channel, public, cross-workspace isolation", async () => {
  const { as } = setup();
  const frank = as("UFRANK", { userName: "Frank Sanders", channelId: "CSHARE" });
  await frank.portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "NVDA", quantity: 10, price: 230 }] });

  await frank.portfolio_manage.execute({ action: "share_with_user", portfolio: "paper", user_id: "UCHRIS" });
  const chrisView = await as("UCHRIS").portfolio_view.execute({ owner: "Frank", mark_to_market: false });
  assert.equal(chrisView.portfolios[0].positions[0].position, "NVDA");
  assert.equal((await as("UALEX").portfolio_view.execute({ owner: "Frank" })).portfolios, undefined);

  await frank.portfolio_manage.execute({ action: "share_with_this_channel", portfolio: "paper" });
  assert.ok((await as("UALEX", { channelId: "CSHARE" }).portfolio_view.execute({ owner: "Frank", mark_to_market: false })).portfolios);
  assert.equal((await as("UALEX", { channelId: "COTHER" }).portfolio_view.execute({ owner: "Frank" })).portfolios, undefined);

  await frank.portfolio_manage.execute({ action: "set_visibility", portfolio: "paper", visibility: "public" });
  assert.ok((await as("UDYLAN").portfolio_view.execute({ owner: "frank", mark_to_market: false })).portfolios);
  assert.equal((await as("UDYLAN", { workspace: "other" }).portfolio_view.execute({ owner: "frank" })).portfolios, undefined);
  assert.equal((await as("UFRANK", { workspace: "other" }).portfolio_holdings_check.execute({ symbols: ["NVDA"] })).has_portfolios, false);
});

test("a user cannot void someone else's trades", async () => {
  const { as } = setup();
  const frank = as("UFRANK");
  const res = await frank.portfolio_log_trade.execute({ kind: "real", legs: [{ action: "buy", symbol: "TSLA", quantity: 5, price: 400 }] });
  const id = res.logged[0].trade_id;
  const attempt = await as("UMALLORY").portfolio_void_trade.execute({ trade_ids: [id] });
  assert.match(attempt.error, /No matching/);
  const ok = await frank.portfolio_void_trade.execute({ trade_ids: [id], reason: "typo" });
  assert.equal(ok.voided.length, 1);
  const after = await frank.portfolio_view.execute({ mark_to_market: false });
  assert.equal(after.portfolios[0].positions.length, 0);
});

test("paper and real are kept apart", async () => {
  const { as } = setup();
  const u = as("UFRANK");
  await u.portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "AMD", quantity: 1, price: 100 }] });
  await u.portfolio_log_trade.execute({ kind: "real", legs: [{ action: "buy", symbol: "AMD", quantity: 2, price: 110 }] });
  const check = await u.portfolio_holdings_check.execute({ symbols: ["AMD", "INTC"] });
  assert.deepEqual(check.held.AMD.map((h) => h.kind).sort(), ["paper", "real"]);
  assert.deepEqual(check.not_held, ["INTC"]);
  const mismatch = await u.portfolio_log_trade.execute({ kind: "real", portfolio: "Paper", legs: [{ action: "buy", symbol: "AMD", quantity: 1, price: 1 }] });
  assert.match(mismatch.error, /paper portfolio/);
});

test("average cost, partial close, flip, and cash tracking", () => {
  const t = (id, action, quantity, price, extra = {}) => ({ id, action, quantity, price, asset_type: "stock", symbol: "X", multiplier: 1, fees: 0, executed_at: `2026-01-0${id}`, ...extra });
  const { open, closed } = computePositions([t(1, "buy", 100, 10), t(2, "buy", 100, 20), t(3, "sell", 50, 30)]);
  assert.equal(open[0].qty, 150);
  assert.equal(open[0].avg_price, 15);
  assert.equal(open[0].realized_pnl, 750);
  assert.equal(closed.length, 0);

  const flip = computePositions([t(1, "buy", 10, 10), t(2, "sell", 15, 12)]);
  assert.equal(flip.open[0].qty, -5);
  assert.equal(flip.open[0].avg_price, 12);
  assert.equal(flip.open[0].realized_pnl, 20);

  const opt = computePositions([
    { id: 1, action: "sell", quantity: 1, price: 6.55, asset_type: "option", symbol: "NVDA", option_right: "call", strike: 250, expiry: "2026-11-20", multiplier: 100, fees: 0, executed_at: "a" },
    { id: 2, action: "buy", quantity: 1, price: 3.0, asset_type: "option", symbol: "NVDA", option_right: "call", strike: 250, expiry: "2026-11-20", multiplier: 100, fees: 0, executed_at: "b" },
  ]);
  assert.equal(opt.closed[0].realized_pnl, 355);
  assert.equal(opt.cash_flow, 355);
});

test("backdated trade without a price is refused", async () => {
  const { as } = setup({ quotes: { NFLX: { price: 70 } } });
  await as("UFRANK").portfolio_manage.execute({ action: "create", name: "Roth", kind: "real", starting_cash: 10000 });
  const res = await as("UFRANK").portfolio_log_trade.execute({ portfolio: "roth", executed_at: "2026-01-05", legs: [{ action: "buy", symbol: "NFLX", quantity: 1 }] });
  assert.match(res.error, /backdated/);
});

test("no user in context means no portfolio access", async () => {
  const tools = buildPortfolioTools({ tool, z, Database, execFileAsync: async () => ({}), deployment: { portfolios: { db_path: path.join(mkdtempSync(path.join(tmpdir(), "pf-")), "x.db") } }, context: {} });
  const res = await tools.portfolio_view.execute({});
  assert.match(res.error, /can't tell who/);
});

test("option chains with bare NaN fields still price", async () => {
  const chain = '{"expiry": "2099-11-20", "spot": 241.2, "available_expiries": ["2099-11-20"], "calls": [{"strike": 250.0, "bid": 8.1, "ask": 8.15, "lastPrice": 8.0, "volume": NaN, "openInterest": 12}]}';
  const { as } = setup({ quotes: { "NVDA|2099-11-20|calls": chain } });
  const res = await as("UFRANK").portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "sell", symbol: "NVDA", quantity: 1, option_right: "call", strike: 250, expiry: "2099-11-20" }] });
  assert.equal(res.error, undefined, JSON.stringify(res));
  assert.equal(res.logged[0].price, 8.13);
  assert.equal(res.logged[0].price_source, "market_mid");
});

test("quote symbols: crypto, collisions, share classes, indexes", async () => {
  const { quoteSymbol } = await import("../gateway/lib/quotes.js");
  assert.equal(quoteSymbol("ETH", "crypto"), "ETH-USD");
  assert.equal(quoteSymbol("UNI", "crypto"), "UNI7083-USD");
  assert.equal(quoteSymbol("TAO", "crypto"), "TAO22974-USD");
  assert.equal(quoteSymbol("BTC-USD", "crypto"), "BTC-USD");
  assert.equal(quoteSymbol("BRK.B", "stock"), "BRK-B");
  assert.equal(quoteSymbol("SPX", "option"), "^SPX");
  assert.equal(quoteSymbol("NFLX", "stock"), "NFLX");
});

test("import positions: cost basis, shorts, unknown basis, mode guards", async () => {
  const { as } = setup({ quotes: { "ETH-USD": { price: 2600 }, "UNI7083-USD": { price: 8.2 }, NVDA: { price: 240 } } });
  const alex = as("UALEX", { userName: "Alex" });
  const first = await alex.portfolio_import_positions.execute({
    portfolio: "Brokerage A", kind: "real", as_of: "2026-10-06",
    positions: [
      { symbol: "NVDA", quantity: 650, avg_cost: 46.6454 },
      { symbol: "HIMS", quantity: -5, avg_cost: 3.26, option_right: "put", strike: 20, expiry: "2027-01-15" },
    ],
  });
  assert.equal(first.error, undefined, JSON.stringify(first));
  assert.equal(first.imported, 2);
  assert.equal(first.cost_basis_total, round2(650 * 46.6454 - 5 * 3.26 * 100));

  const again = await alex.portfolio_import_positions.execute({ portfolio: "Brokerage A", kind: "real", positions: [{ symbol: "AAPL", quantity: 1, avg_cost: 1 }] });
  assert.match(again.error, /already has/);

  const crypto = await alex.portfolio_import_positions.execute({
    portfolio: "Coinbase", kind: "real",
    positions: [{ symbol: "ETH", asset_type: "crypto", quantity: 115.70366176, note: "49% staked" }, { symbol: "UNI", asset_type: "crypto", quantity: 1711.197023 }],
  });
  assert.deepEqual(crypto.basis_unknown, ["ETH", "UNI"]);
  const view = await alex.portfolio_view.execute({ portfolio: "coinbase" });
  const eth = view.portfolios[0].positions.find((p) => p.position === "ETH");
  assert.equal(eth.mark, 2600);
  assert.match(eth.basis_note, /cost basis unknown/);

  const replaced = await alex.portfolio_import_positions.execute({ portfolio: "Brokerage A", kind: "real", mode: "replace", positions: [{ symbol: "NVDA", quantity: 600, avg_cost: 50 }] });
  assert.equal(replaced.voided_previous_trades, 2);
  const after = await alex.portfolio_view.execute({ portfolio: "Brokerage A", mark_to_market: false });
  assert.deepEqual(after.portfolios[0].positions.map((p) => [p.position, p.qty]), [["NVDA", 600]]);

  const stranger = await as("UOTHER").portfolio_view.execute({ owner: "Alex" });
  assert.equal(stranger.portfolios, undefined);
});

function round2(n) {
  return Math.round(n * 100) / 100;
}

test("combined view across accounts: positions, underlying roll-up, paper excluded", async () => {
  const chain = { expiry: "2099-01-15", spot: 340, available_expiries: ["2099-01-15"], calls: [{ strike: 200, bid: 140, ask: 150, lastPrice: 145 }] };
  const { as } = setup({ quotes: { GOOGL: { price: 350 }, GOOG: { price: 345 }, NVDA: { price: 240 }, "GOOG|2099-01-15|calls": chain } });
  const j = as("UALEX", { userName: "Alex" });
  await j.portfolio_import_positions.execute({ portfolio: "Alex IRA", kind: "real", account_type: "traditional_ira", positions: [{ symbol: "GOOGL", quantity: 100, avg_cost: 100 }, { symbol: "NVDA", quantity: 10, avg_cost: 50 }] });
  await j.portfolio_import_positions.execute({ portfolio: "Family Fund", kind: "real", account_type: "taxable", positions: [
    { symbol: "GOOGL", quantity: 50, avg_cost: 200 }, { symbol: "GOOG", quantity: 10, avg_cost: 300 },
    { symbol: "GOOG", quantity: 1, avg_cost: 129, option_right: "call", strike: 200, expiry: "2099-01-15" },
  ] });
  await j.portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "NVDA", quantity: 1000, price: 1 }] });

  const byPos = await j.portfolio_view.execute({ combine: true });
  assert.match(byPos.scope.source, /real only/);
  assert.deepEqual(byPos.scope.excluded, ["Paper"]);
  const googl = byPos.holdings.find((h) => h.position === "GOOGL");
  assert.equal(googl.qty, 150);
  assert.equal(googl.market_value, 52500);
  assert.equal(googl.avg_price, Math.round(((100 * 100 + 50 * 200) / 150) * 10000) / 10000);
  assert.equal(googl.accounts.length, 2);
  const nvda = byPos.holdings.find((h) => h.position === "NVDA");
  assert.equal(nvda.qty, 10, "paper NVDA must not be combined into real holdings");
  assert.equal(byPos.holdings[0].position, "GOOGL");
  assert.equal(byPos.accounts.find((a) => a.portfolio === "Alex IRA").account_type, "traditional_ira");

  const byIssuer = await j.portfolio_view.execute({ combine: true, group_by: "underlying" });
  const alphabet = byIssuer.holdings_by_underlying.find((h) => h.underlying === "GOOGL");
  assert.equal(alphabet.market_value, 52500 + 3450 + 14500);
  assert.equal(alphabet.accounts.length, 4);
  assert.equal(byIssuer.totals.market_value, 52500 + 3450 + 14500 + 2400);

  const top1 = await j.portfolio_view.execute({ combine: true, limit: 1 });
  assert.equal(top1.holdings.length, 1);
  assert.match(top1.showing, /top 1 of/);

  const all = await j.portfolio_view.execute({ combine: true, kind: "all", mark_to_market: false });
  assert.equal(all.holdings.find((h) => h.position === "NVDA").qty, 1010);

  const set = await j.portfolio_manage.execute({ action: "set_notes", portfolio: "Alex IRA", notes: "Alex's traditional IRA" });
  assert.equal(set.updated.notes, "Alex's traditional IRA");
});

test("account_type column is added to an existing database", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pf-mig-"));
  dirs.push(dir);
  const dbPath = path.join(dir, "portfolios.db");
  const old = new Database(dbPath);
  old.exec("CREATE TABLE portfolios (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_key TEXT NOT NULL, platform TEXT NOT NULL, workspace TEXT NOT NULL, owner_user_id TEXT NOT NULL, owner_name TEXT, name TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', shared_users TEXT NOT NULL DEFAULT '[]', shared_channels TEXT NOT NULL DEFAULT '[]', is_default INTEGER NOT NULL DEFAULT 0, starting_cash REAL, notes TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, UNIQUE (owner_key, name))");
  old.close();
  const { openStore } = await import("../gateway/lib/store.js");
  const db = openStore({ Database, dbPath });
  assert.ok(db.prepare("PRAGMA table_info(portfolios)").all().some((c) => c.name === "account_type"));
});

test("groups: default group drives unqualified combined views; filters compose", async () => {
  const { as } = setup({ quotes: { AAA: { price: 10 }, BBB: { price: 20 }, CCC: { price: 30 }, DDD: { price: 40 } } });
  const j = as("UALEX", { userName: "Alex" });
  await j.portfolio_import_positions.execute({ portfolio: "Alex IRA", kind: "real", account_type: "traditional_ira", positions: [{ symbol: "AAA", quantity: 1, avg_cost: 1 }] });
  await j.portfolio_import_positions.execute({ portfolio: "Family Fund", kind: "real", account_type: "taxable", positions: [{ symbol: "BBB", quantity: 1, avg_cost: 1 }] });
  await j.portfolio_import_positions.execute({ portfolio: "Play Money", kind: "real", account_type: "taxable", positions: [{ symbol: "CCC", quantity: 1, avg_cost: 1 }] });
  await j.portfolio_import_positions.execute({ portfolio: "Kids Paper", kind: "paper", positions: [{ symbol: "DDD", quantity: 1, avg_cost: 1 }] });

  const noDefault = await j.portfolio_view.execute({ combine: true });
  assert.deepEqual(noDefault.scope.included.sort(), ["Alex IRA", "Family Fund", "Play Money"]);
  assert.match(noDefault.scope.source, /real only/);

  for (const name of ["Alex IRA", "Family Fund", "Kids Paper"]) {
    const r = await j.portfolio_manage.execute({ action: "add_to_group", portfolio: name, group: "Household" });
    assert.deepEqual(r.updated.groups, ["Household"]);
  }
  const bad = await j.portfolio_manage.execute({ action: "set_default_group", group: "Nope" });
  assert.match(bad.error, /No portfolios/);
  const def = await j.portfolio_manage.execute({ action: "set_default_group", group: "household" });
  assert.equal(def.default_group, "Household");

  const mine = await j.portfolio_view.execute({ combine: true });
  assert.match(mine.scope.source, /default group "Household"/);
  assert.deepEqual(mine.scope.included.sort(), ["Alex IRA", "Family Fund", "Kids Paper"], "explicit group membership includes paper");
  assert.deepEqual(mine.scope.excluded, ["Play Money"]);
  assert.equal(mine.totals.market_value, 10 + 20 + 40);

  const ira = await j.portfolio_view.execute({ combine: true, account_type: "traditional_ira" });
  assert.deepEqual(ira.scope.included, ["Alex IRA"]);
  const everything = await j.portfolio_view.execute({ combine: true, kind: "all" });
  assert.equal(everything.scope.included.length, 4);
  const grp = await j.portfolio_view.execute({ combine: true, group: "HOUSEHOLD", kind: "real" });
  assert.deepEqual(grp.scope.included.sort(), ["Alex IRA", "Family Fund"]);

  const dir = await j.portfolio_directory.execute({});
  assert.equal(dir.default_group, "Household");
  assert.deepEqual(dir.groups[0].portfolios.sort(), ["Alex IRA", "Family Fund", "Kids Paper"]);

  await j.portfolio_manage.execute({ action: "remove_from_group", portfolio: "Kids Paper", group: "Household" });
  assert.deepEqual((await j.portfolio_view.execute({ combine: true })).scope.included.sort(), ["Alex IRA", "Family Fund"]);

  const other = await as("UOTHER").portfolio_view.execute({ combine: true, owner: "Alex", group: "Household" });
  assert.ok(other.error);
});

test("quote cache is shared across turns and expires", async () => {
  clearQuoteCache();
  const { createQuoter } = await import("../gateway/lib/quotes.js");
  let calls = 0;
  const execFileAsync = async () => { calls += 1; return { stdout: JSON.stringify({ price: 5 }) }; };
  const a = createQuoter({ command: ["q"], execFileAsync, ttlMs: 50 });
  const b = createQuoter({ command: ["q"], execFileAsync, ttlMs: 50 });
  await a.stock("ZZZ");
  await b.stock("ZZZ");
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 60));
  await b.stock("ZZZ");
  assert.equal(calls, 2);
});

test("linked people: one book across workspaces, legacy books adopted, others unaffected", async () => {
  const { as: asUnlinked, dbPath } = setup();
  await asUnlinked("UJ_IG", { userName: "Alex", workspace: "ig" }).portfolio_import_positions.execute({ portfolio: "Alex IRA", kind: "real", positions: [{ symbol: "NVDA", quantity: 10, avg_cost: 50 }] });
  await asUnlinked("UJ_IG", { workspace: "ig" }).portfolio_manage.execute({ action: "add_to_group", portfolio: "Alex IRA", group: "Household" });
  await asUnlinked("UJ_IG", { workspace: "ig" }).portfolio_manage.execute({ action: "set_default_group", group: "Household" });
  await asUnlinked("UJ_MM", { userName: "Alex", workspace: "mm" }).portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "AMD", quantity: 1, price: 100 }] });
  await asUnlinked("UJ_IG", { workspace: "ig" }).portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "TSLA", quantity: 1, price: 300 }] });
  await asUnlinked("UFRANK", { userName: "Frank", workspace: "ig" }).portfolio_log_trade.execute({ kind: "paper", legs: [{ action: "buy", symbol: "SPY", quantity: 1, price: 700 }] });

  // Without link_people, acme-chat Alex only sees his acme-chat book.
  const before = await asUnlinked("UJ_MM", { workspace: "mm", personId: "alex" }).portfolio_directory.execute({});
  assert.deepEqual(before.yours.map((p) => p.name), ["Paper"]);

  const linked = (userId, workspace) => buildPortfolioTools({
    tool, z, Database, execFileAsync: async () => ({ stdout: "{}" }),
    deployment: { portfolios: { db_path: dbPath, link_people: true } },
    context: { platform: "slack", workspace, userId, userName: "Alex", channelId: "C9", personId: "alex" },
  });
  const fromMm = await linked("UJ_MM", "mm").portfolio_directory.execute({});
  assert.deepEqual(fromMm.yours.map((p) => p.name).sort(), ["Paper"]);
  const fromIg = await linked("UJ_IG", "ig").portfolio_directory.execute({});
  assert.deepEqual(fromIg.yours.map((p) => p.name).sort(), ["Alex IRA", "Paper", "Paper (ig)"]);
  assert.equal(fromIg.default_group, "Household");
  const backInMm = await linked("UJ_MM", "mm").portfolio_view.execute({ combine: true, mark_to_market: false });
  assert.deepEqual(backInMm.scope.included, ["Alex IRA"]);

  // Frank (no person id) keeps his per-workspace book and still can't see Alex's.
  const frank = await asUnlinked("UFRANK", { workspace: "ig" }).portfolio_directory.execute({});
  assert.deepEqual(frank.yours.map((p) => p.name), ["Paper"]);
  assert.equal(frank.visible_to_you.length, 0);
  const peek = await asUnlinked("UFRANK", { workspace: "ig" }).portfolio_view.execute({ owner: "Alex" });
  assert.equal(peek.portfolios, undefined);
});
