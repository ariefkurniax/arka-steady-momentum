# arka-steady-momentum

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/ariefkurniax/arka-steady-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/ariefkurniax/arka-steady-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Arka Steady Momentum: a conservative spot crypto bot racing live on
predicted.gg for the predicted-crypto-week-02 make.fun bounty. Long-or-flat
EMA(6)/EMA(50) momentum on hourly closes for BTC/ETH/SOL, total exposure
capped at 15% of equity. The score is annualized MPPM(gamma=10), whose
variance penalty rewards steady risk-adjusted returns over big swings, so
the bot sizes small and never uses leverage. Strategy choice is backed by
the rolling 7-day backtest in `research/backtest.py`: at gamma=10 a 15%
exposure cap dominated 30%/45% caps and buy-and-hold.

## Run it

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot/bot.mjs
```

The sandbox entrypoint `main.ts` copies `PREDICTED.json` to `/output`.
The bind receipt is produced by `bot/bind.mjs`. No secrets are committed.

---

<sub>Entered on [make.fun](https://make.fun/?ref=328ceq62&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
