# Solana 1H Bar Paper Bot — regime exposure, low turnover

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/JaMorantGoat/solana-1h-bar-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/JaMorantGoat/solana-1h-bar-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Entry for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 25 Wave 2)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
(slug `u-bryanphan-solana-1h-bar-paper-e74995a9`).

TypeScript bot for the house `solana-bars-1h` / `agent-fun/bars-replay/v1`
replay: hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, long-only, ranked by net PnL on the forward 72-hour window, paid
only for beating the equal-weight buy-and-hold baseline (guardrails: at
least 8 trades, max drawdown at most 25%).

## Strategy

Exposure follows a coarse market regime; selection is secondary. See the
header of `main.ts` for the full rules. In short:

1. **Light start.** A 20% defensive-tilted basket (SOL/WETH/JITOSOL
   overweighted) on the first tradable bar, so a rising window is not
   missed while waiting for a signal.
2. **12-bar regime rebalancing.** Names are scored by
   volatility-adjusted 6/12/24-bar momentum plus EMA(12) trend distance,
   minus a small 3-bar reversal term. Exposure follows the median
   12-bar return and breadth: 97% top-4 when clearly rising, 55% top-4
   neutral, 32% top-3 falling, 5% best defensive pair in a severe
   downtrend. Inverse-volatility weights, 24.5% per-name cap, sticky
   holdings and 5%/8.5% no-trade bands keep turnover — and the ~30 bps
   round-trip cost — down.
3. **Wide risk brakes.** A 6-bar crash check (median 6-bar return below
   -4%) cuts to the severe target between rebalances; catastrophic
   stops at -9% from entry / -11% trailing after +6% with a 12-bar
   cooldown; an 8% portfolio-drawdown brake halves target exposure.

Everything is deterministic: no clock, environment or randomness, stable
tie-breaking, sorted order emission — two runs give byte-identical logs.

## Layout

- `main.ts` — the bot (entrypoint; runs as `node main.ts`, Node >= 22.18).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `.makefun/owner.json` — wallet claim file for the GitHub entry route.
- `LICENSE` — MIT.

## Local testing

Graded locally with the official kit CLI (`grade-local --driver process`)
on the published dev window, plus an independent Python simulator
(next-open fills, 10 bps fee + 5 bps slippage per side) over rolling
72-hour windows of the dev data and its sign-flipped mirror (130
windows), to check the strategy is not tuned to one falling window.
Parameters were chosen at the centre of broad plateaus in that
simulator (neighbouring values within noise), not at fitted peaks.
The dev window itself is a downtrend (buy-and-hold about -8.7% over
136 bars), so dev PnL alone is not the selection criterion — margin
over buy-and-hold across rolling windows and the mirror is.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
