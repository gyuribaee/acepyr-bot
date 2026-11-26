#!/usr/bin/env node
/**
 * Acepyr Auto-Trader (Node.js port) — bot prediksi Up/Down 5 menit.
 *
 * Eksekusi trade lewat UI https://www.acepyr.com/live via CDP (Chrome remote debugging).
 * Membaca semua window 5 menit (BTC/ETH/SOL/XRP/BNB/HYPE), mendeteksi edge momentum,
 * lalu masuk lewat panel trade di browser.
 *
 * Aturan entry:
 *   - probabilitas sisi favorit   >= min_prob   (default 0.82)
 *   - selisih harga dari priceToBeat >= min_diff_pct (default 0.08%) searah favorit
 *   - best ask di [ask_min, ask_max] (default 75..85)
 *   - sisa waktu window 55..200 detik
 *
 * Kebutuhan:
 *   - Node.js 22+ (pakai fetch & WebSocket bawaan, TANPA dependency npm)
 *   - Chrome/Chromium dengan --remote-debugging-port=9222, tab Acepyr sudah login
 *
 * Pemakaian:
 *   node index.js --config config.json
 *   node index.js --dry-run
 *   # atau env: ACEPYR_CDP_URL, ACEPYR_AMOUNT, ACEPYR_TOKEN_FILE, dst.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------- Config ----------
const DEFAULTS = {
  cdp_url: 'http://127.0.0.1:9222',
  token_file: null, // null = auto-discover + refresh dari browser
  amount: 400, // ACEPYR per trade
  min_prob: 0.82, // batas bawah probabilitas sisi favorit
  min_diff_pct: 0.08, // minimal pergerakan harga dari priceToBeat (%)
  ask_min: 75, // batas bawah odds
  ask_max: 85, // di atas 85 payout < 17.6% sedangkan rugi = 100% -> EV negatif
  entry_secs_min: 55, // terlalu mepet = skip
  entry_secs_max: 200, // terlalu awal = tunggu
  poll_interval: 6, // detik antar scan
  api_base: 'https://api.acepyr.com',
  log_file: null, // null = stdout saja
  dry_run: false, // true = hanya log sinyal, tidak trade
};

const NUMERIC_KEYS = [
  'amount', 'min_prob', 'min_diff_pct', 'ask_min', 'ask_max',
  'entry_secs_min', 'entry_secs_max', 'poll_interval',
];

function loadConfig() {
  const argv = process.argv.slice(2);
  let configPath = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configPath = argv[++i];
    else if (argv[i].startsWith('--config=')) configPath = argv[i].slice(9);
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('Usage: node index.js [--config config.json] [--dry-run]');
      process.exit(0);
    }
  }

  const cfg = { ...DEFAULTS };
  if (configPath && fs.existsSync(configPath)) {
    Object.assign(cfg, JSON.parse(fs.readFileSync(configPath, 'utf8')));
  }

  const envMap = {
    ACEPYR_CDP_URL: 'cdp_url',
    ACEPYR_AMOUNT: 'amount',
    ACEPYR_TOKEN_FILE: 'token_file',
    ACEPYR_MIN_PROB: 'min_prob',
    ACEPYR_MIN_DIFF_PCT: 'min_diff_pct',
    ACEPYR_ASK_MIN: 'ask_min',
    ACEPYR_ASK_MAX: 'ask_max',
    ACEPYR_API_BASE: 'api_base',
  };
  for (const [env, key] of Object.entries(envMap)) {
    if (process.env[env]) cfg[key] = process.env[env];
  }
  if (dryRun) cfg.dry_run = true;

  for (const k of NUMERIC_KEYS) {
    cfg[k] = Number(cfg[k]);
    if (!Number.isFinite(cfg[k])) {
      console.error(`Config "${k}" tidak valid`);
      process.exit(1);
    }
  }
  return cfg;
}

const CONFIG = loadConfig();

// ---------- Utils ----------
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function log(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  const line = `[${t}] ${msg}`;
  console.log(line);
  if (CONFIG.log_file) {
    try { fs.appendFileSync(CONFIG.log_file, line + '\n'); } catch (_) { /* abaikan */ }
  }
}

// ---------- Token management ----------
const HOME_TOKEN = path.join(os.homedir(), '.acepyr-token.txt');
let TOKEN_FILE = CONFIG.token_file || HOME_TOKEN;
let token = null;

function discoverTokenFile() {
  const candidates = [HOME_TOKEN, path.join(__dirname, '.acepyr-token.txt')];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).size > 100) return c;
    } catch (_) { /* lanjut */ }
  }
  return TOKEN_FILE;
}

async function refreshTokenFromBrowser() {
  try {
    const tabs = await getTabs();
    const tab = tabs.find((t) => (t.url || '').includes('acepyr'));
    if (!tab) return null;
    const tok = await cdpEvalOnTab(tab, `(() => {
      const keys = Object.keys(localStorage).filter(k => k.includes('sb-') && k.includes('auth-token'));
      for (const k of keys) {
        try {
          const v = JSON.parse(localStorage.getItem(k));
          if (v && v.access_token) return v.access_token;
        } catch (e) {}
      }
      return null;
    })()`, 15);
    if (typeof tok === 'string' && tok) {
      for (const p of new Set([TOKEN_FILE, HOME_TOKEN])) {
        try {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, tok, { mode: 0o600 });
        } catch (_) { /* abaikan */ }
      }
      return tok;
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function loadToken() {
  TOKEN_FILE = discoverTokenFile();
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch (_) { /* lanjut */ }
  const tok = await refreshTokenFromBrowser();
  if (tok) return tok;
  log('ERROR: token tidak tersedia. Buka Acepyr di browser (sudah login) atau set ACEPYR_TOKEN_FILE.');
  process.exit(1);
}

// ---------- API ----------
async function api(p, method = 'GET', body = null, retried = false) {
  const url = `${CONFIG.api_base}${p}`;
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/146.0.0.0',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Origin: 'https://www.acepyr.com',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
    });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); } catch (_) { data = raw.slice(0, 300); }

    // token kedaluwarsa -> coba refresh sekali saja
    if (res.status === 401 && !retried) {
      const newTok = await refreshTokenFromBrowser();
      if (newTok) {
        token = newTok;
        return api(p, method, body, true);
      }
    }
    return [res.status, data];
  } catch (e) {
    return ['ERR', String(e.message || e).slice(0, 200)];
  }
}

// ---------- CDP helpers ----------
async function getTabs() {
  const res = await fetch(`${CONFIG.cdp_url}/json/list`, { signal: AbortSignal.timeout(10000) });
  return res.json();
}

/** Jalankan Runtime.evaluate di satu tab lewat websocket CDP. */
function cdpEvalOnTab(tab, expression, timeoutSec = 15) {
  return new Promise((resolve, reject) => {
    let done = false;
    let ws;
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws && ws.close(); } catch (_) { /* abaikan */ }
      fn(val);
    };
    const timer = setTimeout(() => finish(reject, new Error('cdp-timeout')), timeoutSec * 1000);
    try {
      ws = new WebSocket(tab.webSocketDebuggerUrl);
    } catch (e) {
      return finish(reject, e);
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true },
      }));
    };
    ws.onmessage = (ev) => {
      let r;
      try { r = JSON.parse(ev.data); } catch (_) { return; }
      if (r.id === 1) finish(resolve, r.result && r.result.result ? r.result.result.value : undefined);
    };
    ws.onerror = (e) => finish(reject, new Error(`ws-error:${e.message || 'unknown'}`));
    ws.onclose = () => finish(reject, new Error('ws-closed'));
  });
}

/** Seperti cdp_exec di versi Python: kembalikan string error ('no-tab', 'ws-err:...') bila gagal. */
async function cdpExec(expression, timeout = 15) {
  let tab;
  try {
    tab = (await getTabs()).find((t) => (t.url || '').includes('acepyr'));
  } catch (_) {
    return 'no-tab';
  }
  if (!tab) return 'no-tab';
  try {
    return await cdpEvalOnTab(tab, expression, timeout);
  } catch (e) {
    return `ev-err:${e.message}`;
  }
}

async function gotoMarket(symbol) {
  await cdpExec("window.location.href = '/live'", 8);
  await sleep(4);
  let res = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await cdpExec(`(() => {
      const cards = [...document.querySelectorAll('.auspex-hero-lb')];
      const card = cards.find(c => (c.innerText||'').includes(${JSON.stringify(symbol)}) && (c.innerText||'').includes('5 Min'));
      if (!card) return 'no-card';
      const btn = card.querySelector('.auspex-hero-lb__btn--up, .auspex-hero-lb__btn');
      if (!btn) return 'no-btn';
      btn.click();
      return 'card-clicked';
    })()`, 8);
    if (typeof res === 'string' && res.includes('clicked')) break;
    await sleep(3);
  }
  await sleep(4);
  return res;
}

async function waitForPanel(timeout = 12) {
  for (let i = 0; i < timeout; i++) {
    const has = await cdpExec(`(() => {
      const p = document.querySelector('.otrade-panel');
      if (!p) return 'no-panel';
      const tradeBtn = [...p.querySelectorAll('button')].find(b => (b.innerText||'').trim() === 'Trade');
      return tradeBtn ? 'ready' : 'no-trade-btn';
    })()`, 8);
    if (has === 'ready') return true;
    await sleep(1);
  }
  return false;
}

function clickLiveSlot() {
  return cdpExec(`(() => {
    const live = document.querySelector('.otrade__slot--live');
    if (live && !String(live.className).includes('active')) { live.click(); return 'switched'; }
    return 'already-active';
  })()`, 8);
}

async function executeTradeUI(symbol, side, amount) {
  const res = await cdpExec(`(() => {
    const side = ${JSON.stringify(side)};
    const panel = document.querySelector('.otrade-panel');
    if (!panel) return 'no-panel';
    const btns = [...panel.querySelectorAll('button')];
    const upBtn = btns.find(b => (b.innerText||'').trim() === 'Up' && String(b.className).includes('button-3d'));
    const downBtn = btns.find(b => (b.innerText||'').trim() === 'Down' && String(b.className).includes('button-3d'));
    if (side === 'up' && upBtn && String(upBtn.className).includes('unselected')) upBtn.click();
    else if (side === 'down' && downBtn && String(downBtn.className).includes('unselected')) downBtn.click();
    const buyTab = btns.find(b => (b.innerText||'').trim() === 'Buy' && String(b.className).includes('sliding-tabs__tab'));
    if (buyTab && !String(buyTab.className).includes('active')) buyTab.click();
    return 'side-set';
  })()`, 10);
  await sleep(1.5);

  // input React-controlled: pakai native value setter + dispatch event
  const amt = await cdpExec(`(() => {
    const input = document.querySelector('.otrade-panel__amount-input');
    if (!input) return 'no-amount-input';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(String(amount))});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'amount-set:' + input.value;
  })()`, 10);
  await sleep(1.5);

  const state = await cdpExec(`(() => {
    const panel = document.querySelector('.otrade-panel');
    if (!panel) return 'no-panel';
    const tradeBtn = [...panel.querySelectorAll('button')].find(b => (b.innerText||'').trim() === 'Trade');
    return JSON.stringify({ disabled: tradeBtn ? tradeBtn.disabled : 'nf', text: panel.innerText.slice(-200) });
  })()`, 10);

  const click = await cdpExec(`(() => {
    const panel = document.querySelector('.otrade-panel');
    if (!panel) return 'no-panel';
    const tradeBtn = [...panel.querySelectorAll('button')].find(b => (b.innerText||'').trim() === 'Trade');
    if (!tradeBtn) return 'no-trade-btn';
    if (tradeBtn.disabled) return 'disabled';
    tradeBtn.click();
    return 'trade-clicked';
  })()`, 10);

  return { res, amount: amt, state, click };
}

// ---------- Market data ----------
async function getMarketState() {
  const [s, j] = await api('/api/markets/5min?windows=1');
  if (s !== 200 || !j || typeof j !== 'object') return [null, null];
  const now = j.serverNow;
  const out = [];
  for (const m of j.data || []) {
    const a = m.active;
    if (!a || a.status !== 'active') continue;
    let secs = -1;
    try {
      const v = (new Date(a.windowEnd) - new Date(now)) / 1000;
      if (Number.isFinite(v)) secs = v;
    } catch (_) { /* biarkan -1 */ }
    const pbeat = a.priceToBeat;
    const pnow = a.currentPrice;
    const diff = pbeat && pnow ? ((pnow - pbeat) / pbeat) * 100 : 0;
    const up = a.upProbability ?? 0.5;
    out.push({
      symbol: a.symbol,
      mid: a.marketId,
      up,
      down: 1 - up,
      secs,
      diff,
      windowStart: a.windowStart,
      title: a.title,
      slug: a.slug,
    });
  }
  return [out, now];
}

async function getBestAsk(mid, outcome) {
  const [s, j] = await api(`/api/markets/${mid}/orderbook?outcome=${outcome}`);
  if (s === 200 && j && j.data) {
    const asks = j.data.asks || [];
    if (asks.length) return [asks[0].price, asks[0].shares];
  }
  return [null, 0];
}

async function checkPosition(mid) {
  const [s, j] = await api('/api/markets/user/portfolio');
  if (s === 200 && j && j.data) {
    return (j.data.activePositions || []).some((p) => p.marketId === mid);
  }
  return false;
}

// ---------- Signal logic ----------
function evaluateSignal(mk) {
  if (mk.secs < CONFIG.entry_secs_min || mk.secs > CONFIG.entry_secs_max) return [null, 0];
  if (mk.down >= CONFIG.min_prob && mk.diff <= -CONFIG.min_diff_pct) return ['down', mk.down];
  if (mk.up >= CONFIG.min_prob && mk.diff >= CONFIG.min_diff_pct) return ['up', mk.up];
  return [null, 0];
}

// ---------- Main loop ----------
async function main() {
  token = await loadToken();
  const processedWindows = new Set();
  log(
    `Acepyr Auto-Trader armed | amount=${CONFIG.amount} ACEPYR | prob>=${(CONFIG.min_prob * 100).toFixed(0)}% ` +
    `| diff>=${CONFIG.min_diff_pct}% | ask [${CONFIG.ask_min},${CONFIG.ask_max}] | dry_run=${CONFIG.dry_run}`
  );

  for (;;) {
    try {
      const [markets] = await getMarketState();
      if (!markets || !markets.length) {
        await sleep(CONFIG.poll_interval);
        continue;
      }

      for (const mk of markets) {
        const sym = mk.symbol;
        const win = mk.windowStart; // satu trade per window (semua simbol berbagi windowStart)
        if (processedWindows.has(win)) continue;
        if (mk.secs < 10) {
          processedWindows.add(win);
          continue;
        }

        const [side, prob] = evaluateSignal(mk);
        if (!side) continue;

        // lewati jika sudah punya posisi aktif di market ini
        if (await checkPosition(mk.mid)) {
          processedWindows.add(win);
          continue;
        }

        const [ask] = await getBestAsk(mk.mid, side);
        if (!ask || ask < CONFIG.ask_min || ask > CONFIG.ask_max) continue;

        log(`🎯 SIGNAL ${sym} ${side.toUpperCase()} ask=${ask} prob=${(prob * 100).toFixed(1)}% ` +
            `diff=${(mk.diff >= 0 ? '+' : '') + mk.diff.toFixed(4)}% ${mk.secs.toFixed(0)}s left`);
        processedWindows.add(win);

        if (CONFIG.dry_run) {
          log(`   DRY-RUN: would trade ${CONFIG.amount} ACEPYR ${side} on ${sym}`);
          continue;
        }

        // Navigasi + eksekusi
        await gotoMarket(sym);
        await sleep(2);
        await clickLiveSlot();
        await sleep(2);
        let panelReady = await waitForPanel(15);
        if (!panelReady) {
          await cdpExec("window.location.href = '/live'", 8);
          await sleep(4);
          await gotoMarket(sym);
          await sleep(3);
          await clickLiveSlot();
          await sleep(2);
          panelReady = await waitForPanel(15);
        }
        if (!panelReady) {
          log('   PANEL NOT READY after retries — skip');
          continue;
        }

        const result = await executeTradeUI(sym, side, CONFIG.amount);
        log(`   EXEC: ${JSON.stringify(result)}`);
        await sleep(5);

        const conf = await cdpExec(`(() => {
          const btns = [...document.querySelectorAll('button')];
          const confirm = btns.find(b => /confirm|place|buy up|buy down|submit/i.test((b.innerText||'').trim()));
          const modal = [...document.querySelectorAll('[role=dialog], [class*=modal]')].map(m=>m.innerText).filter(t=>t&&t.length<600).slice(-1)[0] || '';
          return JSON.stringify({confirmBtn: confirm ? confirm.innerText.trim() : null, modal});
        })()`, 10);
        const confLower = String(conf).toLowerCase();
        if (confLower.includes('confirm') || confLower.includes('place')) {
          const clicked = await cdpExec(`(() => {
            const btns = [...document.querySelectorAll('button')];
            const c = btns.find(b => /confirm|place|^buy up$|^buy down$|submit/i.test((b.innerText||'').trim()));
            if (c) { c.click(); return 'confirmed:' + c.innerText.trim(); }
            return 'no-confirm-found';
          })()`, 10);
          log(`   CONFIRM: ${clicked}`);
          await sleep(4);
        }

        // kembali ke /live untuk scan berikutnya
        await sleep(2);
        await cdpExec("window.location.href = '/live'", 8);
        await sleep(3);
      }
    } catch (e) {
      log(`ERR: ${e && e.message ? e.message : e}`);
    }
    await sleep(CONFIG.poll_interval);
  }
}

process.on('SIGINT', () => { log('Dihentikan (SIGINT).'); process.exit(0); });
process.on('SIGTERM', () => { log('Dihentikan (SIGTERM).'); process.exit(0); });

main();
