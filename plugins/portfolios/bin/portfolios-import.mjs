#!/usr/bin/env node
// Import trades for one owner from JSON (migrations, broker exports).
//
//   node bin/portfolios-import.mjs --db PATH --platform slack --workspace ID --user-id U123 \
//     --user-name "Name" --portfolio Paper --kind paper --file trades.json [--dry-run]
//
// trades.json: [{ "strategy_label", "executed_at", "note", "legs": [{ action, symbol, quantity, price,
//   option_right?, strike?, expiry?, asset_type?, multiplier?, fees? }] }]
// or holdings: { "as_of", "note", "positions": [{ symbol, quantity (negative = short), avg_cost? | snapshot_price?,
//   asset_type?, option_right?, strike?, expiry?, note? }] } with --mode new|add|replace

import { readFileSync } from "fs";
import { createRequire } from "module";
import { randomBytes } from "crypto";
import { parseArgs } from "util";
import {
  openStore, closeStore, listOwnPortfolios, matchByName, createPortfolio, normalizeLeg, insertTrades, listTrades, computePositions,
  importPositions,
} from "../gateway/lib/store.js";

const { values: args } = parseArgs({
  options: {
    db: { type: "string" }, platform: { type: "string", default: "slack" }, workspace: { type: "string" },
    "user-id": { type: "string" }, "user-name": { type: "string" }, portfolio: { type: "string" },
    kind: { type: "string" }, file: { type: "string" }, mode: { type: "string", default: "new" },
    "dry-run": { type: "boolean", default: false },
  },
});

for (const key of ["db", "workspace", "user-id", "portfolio", "kind", "file"]) {
  if (!args[key]) {
    console.error(`--${key} is required`);
    process.exit(1);
  }
}

const require = createRequire(new URL("../../gateway/package.json", import.meta.url));
const Database = require("better-sqlite3");
const viewer = {
  key: `${args.platform}:${args.workspace}:${args["user-id"]}`,
  platform: args.platform, workspace: args.workspace, userId: args["user-id"], userName: args["user-name"] || null, channelId: null,
};

const parsed = JSON.parse(readFileSync(args.file, "utf8"));
const holdings = !Array.isArray(parsed) && Array.isArray(parsed.positions) ? parsed : null;
const entries = holdings ? [] : parsed;
const prepared = entries.map((entry) => ({
  ...entry,
  executedAt: new Date(entry.executed_at).toISOString(),
  legs: entry.legs.map((raw) => ({ ...normalizeLeg(raw), price: Number(raw.price), price_source: raw.price_source || "import", fees: raw.fees })),
}));
for (const entry of prepared) {
  for (const leg of entry.legs) if (!(leg.price >= 0)) throw new Error(`Missing price on ${leg.symbol}`);
}

if (args["dry-run"]) {
  console.log(JSON.stringify({ viewer, portfolio: args.portfolio, kind: args.kind, mode: args.mode, holdings, entries: prepared }, null, 2));
  process.exit(0);
}

const db = openStore({ Database, dbPath: args.db });
let { match: portfolio } = matchByName(listOwnPortfolios(db, viewer), args.portfolio);
if (portfolio && portfolio.name.toLowerCase() !== args.portfolio.toLowerCase()) portfolio = null;
if (!portfolio) portfolio = createPortfolio(db, viewer, { name: args.portfolio, kind: args.kind });
if (portfolio.kind !== args.kind) throw new Error(`Portfolio ${portfolio.name} is ${portfolio.kind}, not ${args.kind}`);

if (holdings) {
  const asOf = new Date(holdings.as_of ? `${holdings.as_of}T21:00:00Z` : Date.now()).toISOString();
  const result = importPositions(db, portfolio, holdings.positions, { asOf, mode: args.mode, note: holdings.note });
  if (result.voided) console.log(`Voided ${result.voided} previous trades.`);
}

for (const entry of prepared) {
  const strategyId = entry.legs.length > 1 || entry.strategy_label ? `s_${Date.now().toString(36)}${randomBytes(3).toString("hex")}` : null;
  insertTrades(db, portfolio, entry.legs, { strategyId, strategyLabel: entry.strategy_label, executedAt: entry.executedAt, note: entry.note, rawText: entry.raw_text });
}
const { open } = computePositions(listTrades(db, [portfolio.id]));
console.log(`Imported ${holdings ? holdings.positions.length : prepared.length} ${holdings ? "positions" : "entries"} into ${portfolio.name} (${portfolio.kind}) for ${viewer.key}. Open positions: ${open.length}`);
closeStore(args.db);
