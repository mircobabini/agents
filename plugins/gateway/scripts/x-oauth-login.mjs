import http from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import readline from "node:readline";
import dotenv from "dotenv";
import { loadEnv } from "../src/env.js";
import { XApiClient } from "../src/platforms/x/api.js";
import {
  DEFAULT_OAUTH2_SCOPES,
  XOAuth2TokenManager,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkcePair,
  readTokenFile,
  writeTokenFile,
} from "../src/platforms/x/oauth2.js";

loadEnv();
dotenv.config({ path: join(homedir(), ".env") });

function parseArgs(argv) {
  const opts = {
    redirectUri: process.env.X_REDIRECT_URI || "http://127.0.0.1:8799/callback",
    tokenFile: process.env.X_TOKEN_FILE || "data/x-oauth2-tokens.json",
    scopes: DEFAULT_OAUTH2_SCOPES,
    start: false,
    exchange: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--redirect-uri" && argv[i + 1]) opts.redirectUri = argv[++i];
    else if (arg === "--token-file" && argv[i + 1]) opts.tokenFile = argv[++i];
    else if (arg === "--scopes" && argv[i + 1]) opts.scopes = argv[++i].split(/[\s,]+/).filter(Boolean);
    else if (arg === "--start") opts.start = true;
    else if (arg === "--exchange" && argv[i + 1]) opts.exchange = argv[++i];
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  opts.tokenFile = resolve(opts.tokenFile);
  return opts;
}

function extractCallbackParams(input, expectedState) {
  const trimmed = String(input || "").trim();
  if (!trimmed) throw new Error("Empty authorization input");
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    const err = url.searchParams.get("error");
    if (err) {
      throw new Error(`X denied authorization: ${url.searchParams.get("error_description") || err}`);
    }
    const state = url.searchParams.get("state");
    if (expectedState && state !== expectedState) {
      throw new Error("OAuth state mismatch");
    }
    const code = url.searchParams.get("code");
    if (!code) throw new Error("No ?code= parameter found in redirect URL");
    return code;
  }
  return trimmed;
}

async function finishExchange({ apiBase, clientId, clientSecret, code, redirectUri, codeVerifier, tokenFile, pendingPath }) {
  const tokens = await exchangeCodeForTokens({
    apiBase,
    clientId,
    clientSecret,
    code,
    redirectUri,
    codeVerifier,
  });
  if (!tokens.accessToken) {
    throw new Error("Token exchange did not return an access_token");
  }
  const savedPayload = {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAtMs: tokens.expiresAtMs,
    scope: tokens.scope,
    updatedAt: new Date().toISOString(),
  };
  writeTokenFile(tokenFile, savedPayload);
  if (pendingPath && existsSync(pendingPath)) {
    try { unlinkSync(pendingPath); } catch {}
  }

  const manager = new XOAuth2TokenManager({
    apiBase,
    clientId,
    clientSecret,
    tokenFile,
  });
  const api = new XApiClient({ apiBase, auth: { mode: "oauth2_pkce" }, tokenManager: manager });
  const me = await api.getMe();
  console.log(`Authorized @${me.username} (id=${me.id}) -> ${tokenFile}`);
}

function waitForInteractiveCallback({ redirectUri, expectedState }) {
  const parsed = new URL(redirectUri);
  const canListen =
    parsed.protocol === "http:" &&
    ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);

  return new Promise((resolveCode, rejectCode) => {
    let settled = false;
    let server = null;
    let rl = null;

    const cleanup = () => {
      if (rl) {
        rl.close();
        rl = null;
      }
      if (server) {
        server.close();
        server = null;
      }
    };

    const done = (err, code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) rejectCode(err);
      else resolveCode(code);
    };

    if (canListen) {
      server = http.createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url || "/", `http://${parsed.host}`);
          if (reqUrl.pathname !== parsed.pathname) {
            res.writeHead(404).end("Not found");
            return;
          }
          const code = extractCallbackParams(reqUrl.toString(), expectedState);
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Authorization received. You can close this tab and return to your terminal.");
          done(null, code);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(err.message);
          done(err);
        }
      });
      server.on("error", () => {
        // Port busy or unreachable; stdin fallback stays open.
      });
      server.listen(Number(parsed.port || 80), parsed.hostname);
    }

    if (process.stdin.isTTY) {
      rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.on("line", (line) => {
        try {
          const code = extractCallbackParams(line, expectedState);
          done(null, code);
        } catch (err) {
          console.error(`Invalid redirect URL or code: ${err.message}`);
        }
      });
    }
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/x-oauth-login.mjs [--start] [--exchange <url-or-code>] [--token-file <path>] [--redirect-uri <url>]",
    );
    return;
  }

  const clientId = String(process.env.X_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.X_CLIENT_SECRET || "").trim() || null;
  const apiBase = String(process.env.X_API_BASE || "https://api.x.com").replace(/\/+$/, "");

  if (!clientId) {
    throw new Error("X_CLIENT_ID is required (set in .env or environment)");
  }

  const pendingPath = `${opts.tokenFile}.pending.json`;

  if (opts.exchange) {
    const pending = readTokenFile(pendingPath);
    if (!pending?.verifier) {
      throw new Error(`No pending OAuth state at ${pendingPath}; run with --start first`);
    }
    const code = extractCallbackParams(opts.exchange, pending.state);
    await finishExchange({
      apiBase,
      clientId,
      clientSecret,
      code,
      redirectUri: pending.redirectUri || opts.redirectUri,
      codeVerifier: pending.verifier,
      tokenFile: opts.tokenFile,
      pendingPath,
    });
    return;
  }

  const pkce = generatePkcePair();
  const state = randomBytes(16).toString("hex");
  const authorizeUrl = buildAuthorizeUrl({
    clientId,
    redirectUri: opts.redirectUri,
    scopes: opts.scopes,
    state,
    codeChallenge: pkce.challenge,
  });

  writeTokenFile(pendingPath, {
    state,
    verifier: pkce.verifier,
    redirectUri: opts.redirectUri,
    createdAt: new Date().toISOString(),
  });

  console.log("Open this URL in a browser signed in as the bot's X account:\n");
  console.log(authorizeUrl);
  console.log("");

  if (opts.start) {
    console.log(`Pending PKCE state saved to ${pendingPath}.`);
    console.log(`After approving, paste the redirected URL into:\n  node scripts/x-oauth-login.mjs --exchange "<redirect-url>" --token-file "${opts.tokenFile}"`);
    return;
  }

  console.log(`Waiting for callback on ${opts.redirectUri} (or paste the redirected URL here and press Enter)...`);
  const code = await waitForInteractiveCallback({ redirectUri: opts.redirectUri, expectedState: state });
  await finishExchange({
    apiBase,
    clientId,
    clientSecret,
    code,
    redirectUri: opts.redirectUri,
    codeVerifier: pkce.verifier,
    tokenFile: opts.tokenFile,
    pendingPath,
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
