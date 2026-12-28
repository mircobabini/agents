# Portfolios Plugin

Gateway tools that let an agent keep paper and real portfolios for each person it talks to: "paper buy 100 NFLX at the current price", "sold 2 TSLA Nov 20 450 calls for 6.10", "how are my paper trades doing?", "do I own anything like AMD?".

Gateway-only for now (no web-app `index.ts`). The ledger is SQLite. Positions are replayed from an append-only trades table using average cost, so voiding a trade just drops it out of the math.

## Privacy model

Enforced in code, not in the prompt:

- **Owner = the person talking.** Every write uses `platform:workspace:userId` from the turn context. No tool takes an owner for writes, so nobody can log into, void, or reconfigure someone else's book.
- **Private by default.** Other people see a portfolio only if its owner made it `public` (same platform + workspace only), shared it with their user id, or shared it with the channel they're asking in.
- **Owners see their own data anywhere.** `portfolio_holdings_check` is meant to be called whenever someone mentions a ticker, so the agent can say "you hold NFLX, want to see how it's doing?" even in a public channel. It only ever answers about the caller.
- **Optional cross-workspace identity.** With `portfolios.link_people: true`, a speaker the deployment resolves to a configured person (admin-curated Slack ids in `people:`) owns one book keyed `person:<id>`, shared by every workspace and agent pointing at the same DB. Their old per-workspace portfolios are adopted on first use (name clashes get the workspace appended). Person ids must mean the same human in every deployment that links them. Public/shared visibility still applies only in the portfolio's home workspace. Unmapped speakers keep per-workspace books.
- **No admin tools.** Admins debug with `sqlite3` on the box.
- Portfolio data never goes into agent memory. If memories about stocks or trades exist from chat archives, the DB is still the source of truth for holdings.

## Tools

| Tool | What it does |
|------|--------------|
| `portfolio_log_trade` | Log 1–8 legs (stock, ETF, crypto, options, spreads) for the caller. Omit `price` to fill at market (option mid by default, `natural`/`last` optional). Auto-creates a private `Paper`/`Real` portfolio when the caller has none of that kind. |
| `portfolio_import_positions` | Bulk-load existing holdings (from a broker/exchange screenshot or statement) as opening positions. Negative quantity = short. Rows without `avg_cost` are recorded at the current market price and flagged basis-unknown. `mode`: `new` (must be empty), `add`, `replace` (voids existing trades, for a fresh statement). |
| `portfolio_view` | Positions with mark-to-market, DTE, unrealized/realized P&L, cash/equity when tracked. `owner` reads another person's shared portfolio. `combine: true` merges accounts into one list sorted by value with per-account breakdown and weights (`group_by: "underlying"` rolls options and share classes like GOOG/GOOGL into one company; `limit` for top N). Scope: `portfolio`, `group`, `account_type`, `kind`. An unqualified combined view uses the owner's default group, else all real portfolios. Every response carries `scope` (included/excluded accounts). |
| `portfolio_holdings_check` | Does the caller hold these symbols? Also returns their other tickers so the agent can spot similar names. No quotes, fast. |
| `portfolio_trades` | Ledger with trade ids and strategy ids. |
| `portfolio_void_trade` | Void trades or a whole strategy (undo, or void + re-log to edit). |
| `portfolio_manage` | create, rename, set_default, set_account_type (taxable, traditional_ira, roth_ira, 401k, hsa, trust, other), set_notes, add_to_group / remove_from_group, set_default_group, set_visibility, share_with_user / unshare_user, share_with_this_channel / unshare_this_channel, set_starting_cash, archive. |
| `portfolio_directory` | The caller's portfolios and sharing settings, plus others' portfolios visible to them. |

## Setup

```yaml
# deployment.yaml
tools:
  plugin_dirs:
    - /path/to/agents/plugins/portfolios/gateway

portfolios:
  db_path: /srv/agent-workspaces/<agent>/data/portfolios.db   # default: next to history.db_path
  quote_command: [/path/to/python3, /path/to/stock-data.py]   # optional; or PORTFOLIOS_QUOTE_CMD
  link_people: false   # true: configured people share one book across workspaces/agents on this DB
```

Then allow-list the tool names in the ACL profiles that should have them.

Quotes are cached for `PORTFOLIOS_QUOTE_TTL_SECONDS` (default 120) across turns, so follow-up questions don't re-price everything.

`quote_command` is any CLI that speaks `stock-data.py`'s JSON contract: `<cmd> --json quote SYMBOL` (needs `price`) and `<cmd> --json options SYMBOL --expiry YYYY-MM-DD --type calls|puts --moneyness all` (needs `expiry`, `spot`, `available_expiries`, and `calls`/`puts` rows with `strike`, `bid`, `ask`, `lastPrice`). SPX/XSP/NDX/RUT/VIX are quoted as `^SPX` etc.; crypto as `SYMBOL-USD` (UNI and TAO map to Yahoo's `UNI7083-USD` / `TAO22974-USD`); class shares like `BRK.B` as `BRK-B`. Without it, trades need explicit prices and views aren't marked.

## Prompt guidance for deployments

Worth adding to `extra_rules` or a topic context:

- When the user mentions tickers, call `portfolio_holdings_check` first and factor in whether they hold it. Unprompted, say only that they appear to hold it; share size, cost basis, and P&L only when they ask about their position.
- Log trades informally but completely: ask once for anything material that's missing (expiry, strike, contracts vs shares, paper vs real), then log. "At the current price" means omit `price`.
- Never describe another person's holdings from memory or chat history; only `portfolio_view` with `owner` decides what's shared.

## Import

```bash
node bin/portfolios-import.mjs --db PATH --workspace ID --user-id U123 --user-name "Name" \
  --portfolio Paper --kind paper --file trades.json [--mode new|add|replace] [--dry-run]
```

The file is either a list of trades or a holdings snapshot: `{ "as_of": "YYYY-MM-DD", "positions": [{ symbol, quantity, avg_cost | snapshot_price, ... }] }`.

## Ideas not built yet

- Daily watch on held names: news, big moves, earnings dates, posted to the owner.
- Strategy alerts per owner's rules (50% profit hit, 21 DTE, assignment risk, expiry day).
- Expiry settlement helper (expired worthless / assigned → stock leg).
- Performance vs SPY, weekly recap, opt-in leaderboard across public paper portfolios.
- Watchlists, broker CSV/screenshot import, web-app view.

## Tests

```bash
npm test   # needs plugins/gateway/node_modules (better-sqlite3, zod)
```

## Sharing one DB between agents

Several gateway services (each its own Unix user) can point `db_path` at one file: put it in a setgid directory owned by a shared group, make the DB `660`, add the group via `SupplementaryGroups=`, and add the directory to each unit's `ReadWritePaths=` when the unit uses `ProtectSystem=strict`. SQLite gives its `-wal`/`-shm` files the database file's permissions.
