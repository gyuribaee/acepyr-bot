import 'dotenv/config';
import fs from 'node:fs';
import { ethers } from 'ethers';

// ---------- helpers ----------
const env = (k, d = '') => {
  const v = process.env[k];
  return v === undefined ? String(d) : String(v).trim();
};
const bool = (k, d) => env(k, String(d)).toLowerCase() === 'true';
const hours = (k, d) => Number(env(k, String(d))) * 3600_000;
const json = (k, d) => {
  try { return JSON.parse(env(k, d)); }
  catch { throw new Error(`.env ${k} bukan JSON valid`); }
};
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(`[${ts()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- config ----------
let pk = env('PRIVATE_KEY');
if (!pk || pk.includes('ISI_PRIVATE_KEY')) {
  console.error('PRIVATE_KEY belum diisi di .env');
  process.exit(1);
}
if (!pk.startsWith('0x')) pk = '0x' + pk;

const DRY_RUN = bool('DRY_RUN', true);
const RUN_ONCE = bool('RUN_ONCE', false);
const RETRY_MS = Number(env('RETRY_MINUTES', '30')) * 60_000;
const STATE_FILE = 'state.json';

const provider = new ethers.JsonRpcProvider(
  env('RPC_URL', 'https://sepolia.base.org'),
  Number(env('CHAIN_ID', '84532')),
  { staticNetwork: true }
);
const wallet = new ethers.Wallet(pk, provider);

// ---------- state (disimpan agar tidak spam setelah restart) ----------
let state = { next: {}, bets: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

// ---------- core tx sender ----------
function buildContract(address, signature) {
  const iface = new ethers.Interface([`function ${signature}`]);
  const frag = iface.fragments[0];
  const c = new ethers.Contract(address, iface, wallet);
  return { fn: c.getFunction(frag.format('sighash')), name: frag.name };
}

async function send(label, address, signature, args = [], valueEth = '') {
  const { fn, name } = buildContract(address, signature);
  const overrides = valueEth ? { value: ethers.parseEther(valueEth) } : {};
  try {
    const gas = await fn.estimateGas(...args, overrides); // revert = cooldown / syarat belum terpenuhi
    if (DRY_RUN) {
      log(`[DRY] ${label}: ${name}(${args.join(', ')}) OK, est gas ${gas}`);
      return true;
    }
    const tx = await fn(...args, { ...overrides, gasLimit: (gas * 130n) / 100n });
    log(`${label}: tx terkirim ${tx.hash}`);
    const rc = await tx.wait();
    log(`${label}: ${rc.status === 1 ? 'SUKSES' : 'GAGAL'} (block ${rc.blockNumber})`);
    return rc.status === 1;
  } catch (e) {
    log(`${label}: dilewati/gagal -> ${e.shortMessage || e.reason || e.message}`);
    return false;
  }
}

// ---------- tasks ----------
async function faucetTask() {
  const addr = env('FAUCET_CONTRACT');
  if (!addr) { log('faucet: skip (FAUCET_CONTRACT kosong)'); return true; }
  return send('faucet', addr, env('FAUCET_FUNCTION', 'claim()'), json('FAUCET_ARGS', '[]'));
}

async function ensureApproval(token, spender) {
  const erc20 = new ethers.Contract(token, [
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
    'function decimals() view returns (uint8)',
  ], wallet);
  const dec = await erc20.decimals();
  const want = ethers.parseUnits(env('MARKET_APPROVE_AMOUNT', '1000'), dec);
  if ((await erc20.allowance(wallet.address, spender)) >= want) return;
  if (DRY_RUN) { log('[DRY] approve token ke market'); return; }
  const tx = await erc20.approve(spender, want);
  await tx.wait();
  log('approve token selesai', tx.hash);
}

async function marketBetTask() {
  const market = env('MARKET_CONTRACT');
  const sig = env('MARKET_BUY_FUNCTION');
  if (!market || !sig) { log('market-bet: skip (MARKET_CONTRACT/MARKET_BUY_FUNCTION kosong)'); return true; }

  const today = new Date().toISOString().slice(0, 10);
  const max = Number(env('MAX_BETS_PER_DAY', '1'));
  if ((state.bets[today] ?? 0) >= max) { log('market-bet: batas taruhan harian tercapai'); return true; }

  if (env('MARKET_TOKEN')) await ensureApproval(env('MARKET_TOKEN'), market);
  const ok = await send('market-bet', market, sig, json('MARKET_BUY_ARGS', '[]'), env('MARKET_BUY_VALUE_ETH'));
  if (ok && !DRY_RUN) { state.bets[today] = (state.bets[today] ?? 0) + 1; saveState(); }
  return ok;
}

async function marketClaimTask() {
  const market = env('MARKET_CONTRACT');
  const sig = env('MARKET_CLAIM_FUNCTION');
  const ids = json('MARKET_CLAIM_IDS', '[]');
  if (!market || !sig || !ids.length) { log('market-claim: belum dikonfigurasi, skip'); return true; }
  for (const id of ids) {
    await send(`market-claim #${id}`, market, sig, [id]);
    await sleep(2000);
  }
  return true;
}

const tasks = [
  { name: 'faucet', every: hours('FAUCET_INTERVAL_HOURS', 24), run: faucetTask },
  { name: 'market-bet', every: hours('MARKET_INTERVAL_HOURS', 24), run: marketBetTask },
  { name: 'market-claim', every: hours('MARKET_CLAIM_INTERVAL_HOURS', 6), run: marketClaimTask },
];

// ---------- main ----------
async function tick() {
  for (const t of tasks) {
    if (Date.now() < (state.next[t.name] ?? 0)) continue;
    let ok = false;
    try { ok = await t.run(); } catch (e) { log(`${t.name}: error ${e.message}`); }
    state.next[t.name] = Date.now() + (ok ? t.every : RETRY_MS);
    if (!DRY_RUN) saveState();
  }
}

async function main() {
  const net = await provider.getNetwork();
  const bal = await provider.getBalance(wallet.address);
  log(`=== AcepyR Bot ===`);
  log(`Wallet ${wallet.address} | chain ${net.chainId} | saldo ${ethers.formatEther(bal)} ETH`);
  log(DRY_RUN ? 'MODE: DRY_RUN (tidak mengirim transaksi)' : 'MODE: LIVE');
  if (bal === 0n) log('Peringatan: saldo ETH 0, butuh sedikit ETH Base Sepolia untuk gas.');

  // Konfigurasi ringkasan
  log('===== CONFIG SUMMARY =====');
  log(`  PRIVATE_KEY   : ${env('PRIVATE_KEY') ? 'terisi' : 'TIDAK (harus ada)'}`);
  log(`  RPC_URL       : ${env('RPC_URL', '<default>')}`);
  log(`  CHAIN_ID      : ${env('CHAIN_ID', '84532')}`);
  log(`  DRY_RUN       : ${DRY_RUN ? 'yes' : 'no'}`);
  log(`  RUN_ONCE      : ${RUN_ONCE ? 'yes' : 'no'}`);
  log(`  FAUCET_CONTRACT  : ${env('FAUCET_CONTRACT') ? 'set' : 'tidak (task faucet skip)'}`);
  log(`  MARKET_CONTRACT  : ${env('MARKET_CONTRACT') ? 'set' : 'tidak (task market-bet skip)'}`);
  log(`  MARKET_BUY_FUNCTION : ${env('MARKET_BUY_FUNCTION') ? 'set' : 'tidak (task market-bet skip)'}`);
  log(`  MARKET_CLAIM_IDS   : ${env('MARKET_CLAIM_IDS') ? 'set' : 'tidak (task market-claim skip)'}`);
  log('=========================');

  if (RUN_ONCE) { await tick(); return; }
  for (;;) {
    await tick();
    await sleep(60_000);
  }
}

process.on('SIGINT', () => { log('Berhenti.'); process.exit(0); });
main().catch((e) => { console.error(e); process.exit(1); });
