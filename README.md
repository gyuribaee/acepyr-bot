# Acepyr Auto-Trader (Node.js)

Node.js port bot 5-min Up/Down prediction (BTC/ETH/SOL/XRP/BNB/HYPE).

## Prerequisites
- Node.js >= 22 (tanpa npm deps, pakai built-in `fetch` & `WebSocket`)
- Chrome/Chromium dengan `--remote-debugging-port=9222`, tab Acepyr login

## Setup
1. Salin config: `cp config.example.json config.json` (kalau ada) / isi `config.json` manual.
2. Edit `config.json` (cdp_url, amount, thresholds, dst)
3. Jalankan dry run: `npm run dry`
4. Coba 1 siklus: `npm run once`
5. Live: `npm start`

## Config keys (config.json)
| Key | Env | Default | |
---|---|---|---|
| cdp_url | ACEPYR_CDP_URL | 127.0.0.1:9222 | CDP endpoint |
| amount | ACEPYR_AMOUNT | 400 | ACEPYR per trade |
| min_prob | ACEPYR_MIN_PROB | 0.82 | min prob favorit |
| min_diff_pct | ACEPYR_MIN_DIFF_PCT | 0.08 | min diff % |
| ask_min | ACEPYR_ASK_MIN | 75 | odds floor |
| ask_max | ACEPYR_ASK_MAX | 85 | odds ceiling |
| entry_secs_min | | 55 | skip kalau < 55s |
| entry_secs_max | | 200 | skip kalau > 200s |
| poll_interval | | 6 | scan interval (s) |
| api_base | ACEPYR_API_BASE | api.acepyr.com | REST base |
| log_file | | null | log file path |
| dry_run | --dry-run | false | log only, no trade |

## Run
```bash
npm install
npm run dry          # estimasi gas, nggak kirim tx
npm run once         # 1 siklus
npm start            # looping
```

## Safety
- Token JWT auto-refresh dari browser localStorage
- Bukan real money — testnet $ACEPYR only
- Keep `ask <= 85` (loss = 100%, payout < 17.6% di atas 85)
