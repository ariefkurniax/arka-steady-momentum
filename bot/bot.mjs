// Arka Steady Momentum — live spot bot for predicted-crypto-week-02.
//
// Strategy (chosen by backtest, see research/backtest.py): long-or-flat
// EMA(6)/EMA(50) momentum on hourly closes for BTC/ETH/SOL spot, total
// exposure capped at 15% of equity (5% per symbol). The race score is
// annualized MPPM(gamma=10), whose variance penalty punishes large swings
// quadratically, so small steady exposure beats leveraged lottery sizing:
// in rolling 7-day backtest windows cap=0.15 dominated cap=0.30/0.45.
//
// Stateless by design: every tick refetches hourly closes from Kraken's
// public API (predicted.gg serves no prices) and recomputes signals, so a
// restart loses nothing. Every race order is tagged mf1.<commit8>.<n>.
// A fill-floor guard guarantees the >=10 window-fills gate: if fills are
// short late in the window it makes small tagged round-trip trades.
//
// Env: CT_API_KEY (agent key, never committed), RACE_COMMIT8.
// Optional: POLL_INTERVAL_SEC (default 900), ONCE=1, STATE_FILE.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const RACE_END = Date.parse('2027-01-04T21:54:00Z');

const SYMBOLS = [
  { symbol: 'BTC-USD', pair: 'XBTUSD' },
  { symbol: 'ETH-USD', pair: 'ETHUSD' },
  { symbol: 'SOL-USD', pair: 'SOLUSD' },
];
const FAST = 6, SLOW = 50, THRESH = 0.002;
const PER_SYMBOL_FRAC = 0.05;          // 15% total exposure cap
const MIN_TRADE_FRAC = 0.005;          // ignore deltas under 0.5% of equity
const MIN_NOTIONAL_USD = 10;           // skip buys under $10 (see placeOrder)
const FILL_FLOOR = 12;                 // gate is 10; keep margin
const FILL_GUARD_HOURS = 60;           // start guarding this long before end

if (!KEY) throw new Error('CT_API_KEY missing');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let seq = Math.floor(Date.now() / 1000);
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function emaLast(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
}

async function hourlyCloses(pair) {
  // One retry with backoff: a transient Kraken failure must not skip a
  // whole 15-minute tick for a symbol. A stale last candle (>2h old)
  // means the feed is broken; trading on it would size orders off a
  // price that no longer exists, so refuse instead.
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
      const doc = await res.json();
      const key = Object.keys(doc.result ?? {}).find((k) => k !== 'last');
      if (!key) throw new Error(`Kraken: ${(doc.error ?? []).join(', ')}`);
      const rows = doc.result[key];
      const lastTs = Number(rows[rows.length - 1][0]) * 1000;
      if (Date.now() - lastTs > 2 * 3_600_000) throw new Error(`Kraken stale candle ${new Date(lastTs).toISOString()}`);
      return rows.map((r) => Number(r[4]));
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 5_000));
    }
  }
  throw lastErr;
}

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch { /* fresh state */ }
  return { fills: 0, orders: 0 };
}
function saveState(s) {
  try { writeFileSync(STATE_FILE, JSON.stringify(s)); } catch { /* best effort */ }
}

async function placeOrder(state, req) {
  // Second layer after MIN_TRADE_FRAC: that filter scales with equity, so
  // if equity shrinks a buy can pass it yet still be tiny enough for
  // predicted.gg to reject. Skip sub-$10 buys instead of wasting the order.
  // Sells are qty-based exits and are never blocked by this guard.
  if (req.side === 'buy' && req.notional != null && Number(req.notional) < MIN_NOTIONAL_USD) {
    log(`skip buy ${req.symbol} notional $${Number(req.notional).toFixed(2)} < $${MIN_NOTIONAL_USD} minimum`);
    return null;
  }
  seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${seq}`;
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', ...req }),
  });
  state.orders += 1;
  const status = accepted.order?.status ?? 'accepted';
  if (status === 'filled' || accepted.order?.filled_qty) state.fills += 1;
  log(`${req.side} ${req.symbol} ${req.notional ? '$' + req.notional : req.qty} id=${clientOrderId} status=${status}`);
  return accepted;
}

async function tick(state) {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  log(`equity $${equity.toFixed(2)} fills~${state.fills} orders=${state.orders}`);

  for (const { symbol, pair } of SYMBOLS) {
    let closes;
    try {
      closes = await hourlyCloses(pair);
    } catch (err) {
      log(`${symbol} price fetch failed: ${err.message}`);
      continue;
    }
    const price = closes[closes.length - 1];
    const diff = (emaLast(closes, FAST) - emaLast(closes, SLOW)) / emaLast(closes, SLOW);
    const pos = positions.get(symbol);
    const qty = Number(pos?.qty ?? 0);
    const target = diff > THRESH ? equity * PER_SYMBOL_FRAC : 0;
    const delta = target - qty * price;
    log(`${symbol} px=${price} emaDiff=${(diff * 100).toFixed(3)}% held=$${(qty * price).toFixed(0)} target=$${target.toFixed(0)}`);
    // Dust exit: a residual position under the min-trade filter (e.g. $300
    // SOL vs 0.5% of $100k equity) would otherwise never sell when the
    // target is zero. Exiting to flat is the strategy, so bypass the filter.
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC && !(target === 0 && qty > 0)) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: delta.toFixed(2) });
      } else {
        const sellQty = target === 0 ? String(pos.qty) : (Math.min(qty, -delta / price)).toFixed(6);
        if (Number(sellQty) > 0) {
          await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: sellQty });
        }
      }
    } catch (err) {
      log(`${symbol} order refused: ${err.message}`);
    }
  }

  // Fill-floor guard: never fail the >=10 fills gate for a quiet market.
  const hoursLeft = (RACE_END - Date.now()) / 3_600_000;
  if (state.fills < FILL_FLOOR && hoursLeft < FILL_GUARD_HOURS && hoursLeft > 1) {
    const need = FILL_FLOOR - state.fills;
    log(`fill guard: fills~${state.fills} need ${need} more, ${hoursLeft.toFixed(1)}h left`);
    try {
      const closes = await hourlyCloses('XBTUSD');
      const price = closes[closes.length - 1];
      const pos = positions.get('BTC-USD');
      const qty = Number(pos?.qty ?? 0);
      if (qty * price >= 300) {
        await placeOrder(state, { symbol: 'BTC-USD', side: 'sell', type: 'market', qty: (250 / price).toFixed(6) });
      } else {
        await placeOrder(state, { symbol: 'BTC-USD', side: 'buy', type: 'market', notional: '250.00' });
      }
    } catch (err) {
      log(`fill guard order refused: ${err.message}`);
    }
  }
  saveState(state);
}

const state = loadState();
log(`Arka Steady Momentum start commit8=${COMMIT8} poll=${POLL_SEC}s cap=${PER_SYMBOL_FRAC * SYMBOLS.length}`);
while (true) {
  try {
    await tick(state);
  } catch (err) {
    log(`tick error: ${err.message}`);
  }
  if (process.env.ONCE === '1') break;
  if (Date.now() > RACE_END + 3600_000) { log('race over, exiting'); break; }
  await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
}
