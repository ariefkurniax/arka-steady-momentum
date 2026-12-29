"""Backtest spot long/flat momentum variants for predicted-crypto-week-02.

Score: annualized MPPM(gamma=10) over UTC calendar-day splits, as the
competition scorer defines it. Rolling 7-day windows on Kraken hourly data
(~30 days) plus a daily-data sanity run (~2 years, signal on daily bars).
Cost assumption: 5 bp of traded notional per fill (spread+fees guess).
"""
import json, math, itertools

def load(pair, tf):
    d = json.load(open(f"{pair}-{tf}.json"))
    key = [k for k in d["result"] if k != "last"][0]
    rows = d["result"][key]
    return [(int(r[0]), float(r[4])) for r in rows]  # ts, close

def ema_series(xs, n):
    k = 2 / (n + 1); out = []; e = xs[0]
    for x in xs:
        e = x * k + e * (1 - k); out.append(e)
    return out

def mppm(daily_rets, gamma=10):
    T = len(daily_rets)
    s = sum((1 + r) ** (1 - gamma) for r in daily_rets) / T
    return (365 / (1 - gamma)) * math.log(s)

def simulate(series, fast, slow, thresh, cap, cost_bp=5, warmup=None):
    """series: {sym: [(ts, close)]} aligned hourly. Returns equity curve [(ts, eq)]."""
    syms = list(series)
    ts_list = [t for t, _ in series[syms[0]]]
    closes = {s: [c for _, c in series[s]] for s in syms}
    ef = {s: ema_series(closes[s], fast) for s in syms}
    es = {s: ema_series(closes[s], slow) for s in syms}
    warmup = warmup or slow * 2
    cash = 100000.0; pos = {s: 0.0 for s in syms}; curve = []
    per = cap / len(syms)
    for i, ts in enumerate(ts_list):
        eq = cash + sum(pos[s] * closes[s][i] for s in syms)
        curve.append((ts, eq))
        if i < warmup:
            continue
        for s in syms:
            diff = (ef[s][i] - es[s][i]) / es[s][i]
            target = eq * per if diff > thresh else 0.0
            cur = pos[s] * closes[s][i]
            delta = target - cur
            if abs(delta) < eq * 0.01:
                continue
            fee = abs(delta) * cost_bp / 10000
            cash -= delta + fee
            pos[s] += delta / closes[s][i]
    return curve

def daily_rets(curve, start_ts, end_ts):
    """Equity at each UTC midnight split inside [start,end], scorer-style."""
    pts = [(t, e) for t, e in curve if start_ts <= t <= end_ts]
    if len(pts) < 2:
        return []
    bounds = [pts[0][1]]
    day = (pts[0][0] // 86400 + 1) * 86400
    idx = 0
    while day < pts[-1][0]:
        while idx < len(pts) - 1 and pts[idx + 1][0] <= day:
            idx += 1
        bounds.append(pts[idx][1])
        day += 86400
    bounds.append(pts[-1][1])
    return [bounds[i + 1] / bounds[i] - 1 for i in range(len(bounds) - 1)]

def eval_windows(curve, win_days=7, step_days=1):
    t0, t1 = curve[0][0], curve[-1][0]
    scores = []
    start = t0
    while start + win_days * 86400 <= t1:
        rets = daily_rets(curve, start, start + win_days * 86400)
        if len(rets) >= 6:
            scores.append(mppm(rets))
        start += step_days * 86400
    return scores

hourly = {s: load(p, "1h") for s, p in
          [("BTC", "XBTUSD"), ("ETH", "ETHUSD"), ("SOL", "SOLUSD")]}
n = min(len(v) for v in hourly.values())
hourly = {s: v[-n:] for s, v in hourly.items()}
print(f"hourly bars {n}, {n/24:.1f} days")

# buy-and-hold reference at caps
for cap in (0.15, 0.30, 0.45, 1.0):
    curve = simulate(hourly, 1, 1, -1e9, cap)  # always long
    sc = eval_windows(curve)
    print(f"B&H cap={cap:.2f} windows={len(sc)} meanMPPM={sum(sc)/len(sc):+.3f} "
          f"median={sorted(sc)[len(sc)//2]:+.3f} frac>0={sum(1 for x in sc if x>0)/len(sc):.2f}")

results = []
for fast, slow, thresh, cap in itertools.product(
        (6, 12, 24), (50, 100, 200), (0.0, 0.002, 0.004), (0.15, 0.30, 0.45)):
    if fast >= slow:
        continue
    curve = simulate(hourly, fast, slow, thresh, cap)
    sc = eval_windows(curve)
    if not sc:
        continue
    results.append((sum(sc) / len(sc), sorted(sc)[len(sc) // 2],
                    sum(1 for x in sc if x > 0) / len(sc),
                    fast, slow, thresh, cap, len(sc)))
results.sort(reverse=True)
print("\ntop momentum variants (hourly, rolling 7d):")
for r in results[:12]:
    print(f"mean={r[0]:+.3f} med={r[1]:+.3f} frac>0={r[2]:.2f} "
          f"EMA{r[3]}/{r[4]} thr={r[5]} cap={r[6]} windows={r[7]}")
print("\nbottom:")
for r in results[-3:]:
    print(f"mean={r[0]:+.3f} med={r[1]:+.3f} frac>0={r[2]:.2f} "
          f"EMA{r[3]}/{r[4]} thr={r[5]} cap={r[6]}")

# daily-data sanity: EMA5/20 daily, cap variants, rolling 7d windows over ~2y
daily = {s: load(p, "1d") for s, p in
         [("BTC", "XBTUSD"), ("ETH", "ETHUSD"), ("SOL", "SOLUSD")]}
n = min(len(v) for v in daily.values())
daily = {s: v[-n:] for s, v in daily.items()}
print(f"\ndaily bars {n}")
for fast, slow, thresh, cap in [(5, 20, 0.0, 0.30), (5, 20, 0.0, 0.15),
                                (3, 10, 0.0, 0.30), (10, 50, 0.0, 0.30),
                                (1, 1, -1e9, 0.30)]:
    curve = simulate(daily, fast, slow, thresh, cap, warmup=slow * 2)
    sc = eval_windows(curve)
    label = "B&H" if fast == 1 else f"EMA{fast}/{slow}"
    print(f"daily {label} cap={cap} windows={len(sc)} mean={sum(sc)/len(sc):+.3f} "
          f"med={sorted(sc)[len(sc)//2]:+.3f} frac>0={sum(1 for x in sc if x>0)/len(sc):.2f}")
