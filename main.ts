// Pump.fun 6H Paper Sprint (Dec 14) entry: a strong-coin paper-trading
// bot for the pumpfun-replay template (agent-fun/replay/v2), ranked by net
// PnL. Paper money only; no real funds are traded.
//
// The grader runs `node /bot/main.ts`. The strategy lives in strategy.ts;
// the protocol shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for
// byte under vendor/ so the entry is self-contained.
//
// In short: ignore launches, whose first slots lose money after fees and
// fill latency. Buy curves that have already gathered at least 25 SOL of
// real reserve when they dip a fifth to three-fifths below their recent
// high with buyers still stepping in, and sell the partial rebound; ride
// a small stake on curves within a few SOL of completion. Tiny probe
// round trips keep the 20-coin minimum bar in reach on quiet windows.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
