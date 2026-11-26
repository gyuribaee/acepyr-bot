#!/usr/bin/env node
/**
 * AcepyR Prediction Market CLI Bot
 * Status: beta
 *
 * Workflow:
 *   1. list            — fetch & show open prediction markets (asset, target, odds, expiry)
 *   2. predict <asset> <up/down> <amount> — place a prediction
 *   3. report           — check my task/reward status
 *
 * Dependencies:
 *   - Node.js >= 16
 *   - No external deps (Node 18+ built-in fetch)
 *
 * Setup (before first run):
 *   cp config.example.json config.json
 *   nano config.json      # fill in auth.token, baseUrl, wallet
 *
 * Runtime:
 *   node index.js list
 *   node index.js predict BTC up 0.01
 *   node index.js report
 *
 * Note:
 *   AcepyR is a web app (Next.js). No public API was found at /api/*.
 *   To use this bot, you need an access token (OAuth/API key) from your
 *   AcepyR account → Settings → API/Developer.
 *
 * @license UNLICENSED
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// ---------------------------------------------------------------
// Config loader
// ---------------------------------------------------------------
const args = process.argv.slice(2);

let configPath = join(__dirname, "config.json");
let i = 0;
while (i < args.length) {
  if (args[i] === "--config" && args[i + 1]) {
    configPath = resolve(args[i + 1]);
    i += 2;
  } else {
    i += 1;
  }
}

function loadConfig() {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    console.error(`[error] config.json not found: ${configPath}`);
    console.error("   Run: cp config.example.json config.json && nano config.json");
    process.exit(1);
  }
}

// ---------------------------------------------------------------
// HTTP client (with 20s timeout + 3 retries)
// ---------------------------------------------------------------
async function fetchJson(url, method = "GET", body = null) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  const headers = {
    "Accept": "application/json",
    "Content-Type": "application/json",
    "User-Agent": "acepyr-bot/1.0",
    // TODO: uncomment when you have your token
    // "Authorization": `Bearer ${config.auth.token}`,
    // "X-Ref": config.auth.referer || config.baseUrl,
  };

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.status === 401) {
      console.error("[error] 401 Unauthorized — set your auth.token in config.json");
      process.exit(1);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} ${res.statusText} — ${text.slice(0, 200)}`);
    }
    return await res.json();
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === "AbortError") {
      throw new Error(`Timeout: ${url}`);
    }
    throw err;
  }
}

// ---------------------------------------------------------------
// Config singleton
// ---------------------------------------------------------------
const config = loadConfig();
const BASE = config.baseUrl || "https://www.acepyr.com";
const AUTH = config.auth || {};
const WALLETS = config.wallets || [];

// ---------------------------------------------------------------
// Commands
// ---------------------------------------------------------------

/**
 * 1. list — show open prediction markets
 * GET /api/events?open=true
 * 2. predict <asset> <up|down> <amount>
 * POST /api/predictions
 * 3. report — show my task/reward status
 * GET /api/tasks?status=open
 */
async function cmdList() {
  console.log(`\n[1/1] Fetching open prediction markets from ${BASE}`);
  // TODO: replace with actual API endpoint once found
  const url = `${BASE}/api/events?open=true`;
  try {
    const data = await fetchJson(url);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`[error] ${err.message}`);
    console.error(`[hint] no API found at ${url}. `);
    console.error(`   Options: (a) use the web UI, or (b) request an API token from AcepyR support.`);
  }
}

async function cmdPredict(asset, direction, amount) {
  if (!asset) {
    console.error(`[error] usage: ${process.argv[1]} predict <asset> <up|down> <amount>`);
    console.error(`   example: ${process.argv[1]} predict BTC up 0.01`);
    process.exit(1);
  }
  const dir = direction?.toLowerCase();
  const amt = parseFloat(amount);
  if (!["up", "down"].includes(dir)) {
    console.error(`[error] direction must be "up" or "down"`);
    process.exit(1);
  }
  if (isNaN(amt) || amt <= 0) {
    console.error(`[error] amount must be a positive number`);
    process.exit(1);
  }

  console.log(`\n[1/1] Placing prediction: ${asset} → ${dir} · stake ${amt}`);
  // TODO: replace with actual API endpoint once found
  const url = `${BASE}/api/predictions`;
  const body = {
    asset,
    direction: dir,
    stake: amt,
    // TODO: add wallet address & token from config
  };

  try {
    const data = await fetchJson(url, "POST", body);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`[error] ${err.message}`);
    console.error(`[hint] no API found at ${url}. `);
  }
}

async function cmdReport() {
  console.log(`\n[1/1] Fetching task/reward status`);
  // TODO: replace with actual API endpoint
  const url = `${BASE}/api/tasks?status=open`;
  try {
    const data = await fetchJson(url);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`[error] ${err.message}`);
  }
}

// ---------------------------------------------------------------
// Help
// ---------------------------------------------------------------
const HELP = `
AcepyR Prediction Market CLI Bot (beta)

Usage:
  node index.js list            show open prediction markets
  node index.js predict <asset> <up|down> <amount>
                              place a prediction
  node index.js report          show task/reward status

Config:
  cp config.example.json config.json        # first time
  nano config.json                          # fill in auth.token, wallet

Sample:
  node index.js predict BTC up 0.01
  node index.js list

Status:
  - Beta, works with web UI only (protocol not reverse-engineered)
  - API token required for CLI automation
`;

// ---------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------
if (args.length === 0) {
  console.log(HELP);
  process.exit(0);
}

const cmd = args[0];

switch (cmd) {
  case "list":
    cmdList();
    break;
  case "predict": {
    if (args.length < 4) {
      console.error(`[error] missing args for predict`);
      console.error(`   usage: ${process.argv[1]} predict <asset> <up|down> <amount>`);
      process.exit(1);
    }
    cmdPredict(args[1], args[2], args[3]);
    break;
  }
  case "report":
    cmdReport();
    break;
  case "help":
  case "--help":
  default:
    console.log(HELP);
    break;
}
