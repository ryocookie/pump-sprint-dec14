# Pump Sprint Dec 14 — strong-coin dip buyer

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ryocookie/pump-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ryocookie/pump-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)

An entry for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay`
template (`pumpfun-forward-6h`), ranked by net PnL. Paper money only — no
real funds are traded.

## Strategy

Most pump.fun launches die within a few dozen slots, and with a two-slot
fill latency plus ~2.5% round-trip fees, buying the opening tape loses
money. Chasing a curve at the moment it first looks strong loses too:
that crossing is usually the top of a spike. This bot instead buys
proven depth on sale, in two sleeves sharing the five position slots:

- **Dip (main sleeve).** A curve holding at least 25 SOL of real reserve
  that has fallen 20–60% below its 400-slot high, with the latest trade a
  buy and recent net flow non-negative, gets a 1.2 SOL stake built in
  tranches (each within the 1%-of-reserve reply cap). It is sold on a
  +20% rebound, a trailing stop that arms at +20% and trails 12%, a −15%
  hard stop, a creator sell, a stale tape, or after 300 slots.
- **Completion ride (small sleeve).** A curve reaching ~80 SOL of real
  reserve is a few SOL from completing; a 0.4 SOL stake rides to
  completion (the harness closes at final reserves), guarded by a −15%
  stop and a trailing stop.
- **Guardrail probes.** If the bot's distinct-coin count falls behind a
  pace scaled to the 6-hour window, tiny 0.02 SOL round trips on liquid,
  non-crashing curves keep the 20-coin minimum bar in reach.

Coins whose creator has already sold are never bought. The bot is a pure
function of the batches it receives — no clock, no randomness — so its
two graded executions produce identical action logs.

## Run

The grader runs the entrypoint directly (Node 22, no build, no install):

```
node main.ts
```

`main.ts` wires `strategy.ts` to the vendored protocol shim in
`vendor/makefun-bot.ts` (the kit's `sdk/ts/makefun-bot.ts`, byte for
byte). To grade locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

## Layout

- `main.ts` — entrypoint: hands the strategy to the shim's `runBot`.
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's protocol shim (vendored).
- `LICENSE` — MIT.
