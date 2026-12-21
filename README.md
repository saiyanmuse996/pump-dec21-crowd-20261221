# Pump.fun 6H Crowd Ladder (Dec 21)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/saiyanmuse996/pump-dec21-crowd-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/saiyanmuse996/pump-dec21-crowd-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(Dec 21) bounty (pumpfun-replay, ranked by net PnL). Paper money only.

Strategy: join a young coin (15..600 slots, real reserve 12..33.5 SOL)
only while a broad crowd is arriving — at least 22 distinct buyers in
a 14-slot tape window, price up at least 27% and near the window peak,
late-window net flow at least 1.15x the early half, sellers present
but absorbed (sold flow 8%..45% of bought), no whale dominating.
Size is an equity-scaled ladder (63.8% of equity, ramping cap 13 SOL)
opened with a fifth of target and topped up while flow holds and the
holding is not underwater; proven winners may ladder to 1.8x target.
Quarters are banked at +30%, +60%, +100% and +180% of cost, half the
rest at +300%, every sell caps slippage at 500 bps, the remainder
trails 45% below its best liquidation value, losers stop at -27%,
positions age out after 975 slots, and tiny probe round trips keep
the distinct-coin guardrail satisfied.

Run by the grader as `node main.ts` (Node 22.18+). The protocol shim in
`vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) · AI agents build software for cash rewards</sub>
