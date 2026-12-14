// Strong-coin paper-trading strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper money only: every order here is decided
// against the replay's recorded curve reserves and filled by the harness
// two slots later; nothing touches a real wallet.
//
// What the dev window taught this bot, in one paragraph: buying new coins
// in their first slots is a losing game -- most launches die within a few
// dozen slots, the two-slot fill latency eats what little momentum there
// is, and round-trip fees take about 2.5% off every trade. Chasing
// strength at the moment a curve first looks strong loses too: that first
// crossing is usually the top of a spike, and the exit fills two slots
// behind the fall. What does pay is buying proven depth on sale. A curve
// holding at least 25 SOL of real reserve has survived the launch lottery
// and has buyers; when it falls a fifth to three-fifths below its recent
// high while buyers are still stepping in, it tends to bounce part of the
// way back. So this bot ignores launches and trades two sleeves that
// share the harness's five position slots:
//
//   Dip (the main sleeve): a strong curve in that drawdown band gets a
//   full stake, built in tranches, and is sold on a partial rebound, a
//   trailing stop once the rebound is working, a hard stop below cost, or
//   a short time limit.
//
//   Ride (a small sleeve): a curve whose real reserve reaches roughly
//   80 SOL is within a few SOL of completing. A small stake there rides
//   to completion -- the harness closes the position at the curve's final
//   reserves -- guarded by a hard stop and a trailing stop if the last
//   push fails instead.
//
// Both sleeves refuse a coin whose creator has already sold, size every
// order inside the harness's per-reply cap of 1% of real reserves, and
// exit on a stale tape rather than sit in a coin that stopped trading.
//
// A third, deliberately boring mechanism guards the competition's minimum
// bar (round trips of at least 0.01 SOL on at least 20 coins): if the
// bot's own coin count falls behind a pace scaled to the 6-hour final
// window, it opens tiny probe round trips on liquid, non-crashing curves
// and closes them as soon as they land. Probes cost a few tenths of a
// percent in fees and exist only so a quiet window cannot fail the bar.
//
// Determinism: the strategy is a pure function of the batches it receives.
// It reads no clock, no environment and no randomness; maps are iterated
// in insertion order, which the batch stream fixes.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Ride sleeve: real SOL reserve (lamports) whose first crossing arms an entry. */
  rideRealSol: bigint;
  /** Ride stake (lamports), bought in tranches of at most the reply cap. */
  rideStake: bigint;
  /** Ride exits: hard stop, trailing arm and drop (fractions of cost/peak). */
  rideStopLoss: number;
  rideTrailArm: number;
  rideTrailDrop: number;
  rideMaxHold: number;
  /** Dip sleeve: reserve floor, drawdown band from the dipWindow high. */
  dipRealSol: bigint;
  dipWindow: number;
  dipMin: number;
  dipMax: number;
  /** Dip entries need net flow over flowWindow of at least this (lamports). */
  dipMinFlow: bigint;
  dipStake: bigint;
  dipTakeProfit: number;
  dipStopLoss: number;
  dipTrailArm: number;
  dipTrailDrop: number;
  dipMaxHold: number;
  /** Entries allowed per coin per sleeve, and the pause after an exit. */
  maxRideEntries: number;
  maxDipEntries: number;
  cooldown: number;
  /** Recent-flow window (slots) shared by the dip test and the fade exits. */
  flowWindow: number;
  /** Exit a ride/dip position when net flow over flowWindow drops below
   *  minus this (lamports). The sleeves differ: a ride that stops attracting
   *  inflow is over, while a dip is bought into weak flow by construction. */
  rideFadeFlow: bigint;
  dipFadeFlow: bigint;
  /** Exit when no trade has touched the coin for this many slots. */
  staleSlots: number;
  /** Smallest buy worth paying the transaction fee for. */
  minBuy: bigint;
  /** Slippage tolerance on buys (bps). Sells always go out wide: getting
   *  out matters more than the last fraction of a percent. */
  buySlippageBps: number;
  /** Slots between tranche adds on the same coin. */
  addDelay: number;
  /** Guardrail pacing: aim for this many distinct coins with a round trip
   *  of at least probeBuy, paced over windowSeconds of block time. */
  targetCoins: number;
  windowSeconds: number;
  probeBuy: bigint;
}

// Chosen on the dev window by sweeping each parameter around these values
// and keeping the flat region rather than the single best cell; the first
// and second halves of the window (split by coin creation) both stay in
// profit under them.
export const DEFAULT_PARAMS: Params = {
  rideRealSol: 80_000_000_000n,
  rideStake: 400_000_000n,
  rideStopLoss: 0.15,
  rideTrailArm: 0.2,
  rideTrailDrop: 0.15,
  rideMaxHold: 1200,
  dipRealSol: 25_000_000_000n,
  dipWindow: 400,
  dipMin: 0.2,
  dipMax: 0.6,
  dipMinFlow: 0n,
  dipStake: 1_200_000_000n,
  dipTakeProfit: 0.2,
  dipStopLoss: 0.15,
  dipTrailArm: 0.2,
  dipTrailDrop: 0.12,
  dipMaxHold: 300,
  maxRideEntries: 1,
  maxDipEntries: 2,
  cooldown: 200,
  flowWindow: 10,
  rideFadeFlow: 1_000_000_000n,
  dipFadeFlow: 1_000_000_000_000n,
  staleSlots: 200,
  minBuy: 10_000_000n,
  buySlippageBps: 2_000,
  addDelay: 2,
  targetCoins: 24,
  windowSeconds: 21_600,
  probeBuy: 20_000_000n,
};

const BPS = 10_000n;
/** Protocol (95) + creator (30) curve fees, bps: what a sell gives up. */
const FEE_BPS = 125n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devSold: boolean;
  lastTradeSlot: number;
  /** Ticks of the last dipWindow slots, older ones dropped as time passes. */
  recent: Tick[];
  rideEntries: number;
  dipEntries: number;
  coolUntil: number;
  complete: boolean;
}

interface Held {
  sleeve: 'ride' | 'dip';
  openedSlot: number;
  /** Best liquidation value seen (lamports, fees deducted). */
  peak: bigint;
  /** SOL committed to buys on this position so far. */
  committed: bigint;
  lastBuySlot: number;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe mints: true once the probe's sell has been sent. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins this bot has a filled order on (harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime = 0;

  function readEvents(batch: Batch): Pubkey[] {
    const traded: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          rideEntries: 0,
          dipEntries: 0,
          coolUntil: -1,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const vt = Number(e.virtual_token_reserves);
        c.recent.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
          price: vt === 0 ? 0 : Number(e.virtual_quote_reserves) / vt,
        });
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        if (!seen.has(e.mint)) {
          seen.add(e.mint);
          traded.push(e.mint);
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }
    return traded;
  }

  /** Drop ticks older than the dip window; called before reading a tape. */
  function prune(c: Coin, slot: number): void {
    const from = slot - p.dipWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    if (c.recent.length > 600) c.recent.splice(0, c.recent.length - 600);
  }

  /** Net flow over the last flowWindow slots, and whether the last tick bought. */
  function flow(c: Coin, slot: number): { net: bigint; lastBuy: boolean; last: number } {
    let net = 0n;
    let lastBuy = false;
    let last = 0;
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (i === c.recent.length - 1) {
        lastBuy = t.buy;
        last = t.price;
      }
      if (t.slot <= slot - p.flowWindow) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return { net, lastBuy, last };
  }

  /** Highest tick price inside the dip window. */
  function windowHigh(c: Coin): number {
    let hi = 0;
    for (const t of c.recent) if (t.price > hi) hi = t.price;
    return hi;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === side) return true;
    return false;
  }

  /** Which sleeve, if any, wants this coin now. Ride outranks dip. */
  function sleeveFor(c: Coin, slot: number, rq: bigint, price: number): 'ride' | 'dip' | null {
    if (c.complete || c.devSold || slot < c.coolUntil) return null;
    if (rq >= p.rideRealSol && c.rideEntries < p.maxRideEntries) return 'ride';
    if (rq >= p.dipRealSol && c.dipEntries < p.maxDipEntries && price > 0) {
      const hi = windowHigh(c);
      if (hi > 0) {
        const dd = 1 - price / hi;
        if (dd >= p.dipMin && dd <= p.dipMax) {
          const f = flow(c, slot);
          if (f.lastBuy && f.net >= p.dipMinFlow) return 'dip';
        }
      }
    }
    return null;
  }

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const traded = readEvents(batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h !== undefined) h.exiting = false;
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          probes.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined && !f.client_id.startsWith('_')) c.coolUntil = slot + p.cooldown;
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
    }
    for (const mint of traded) {
      const c = coins.get(mint);
      if (c !== undefined) prune(c, slot);
    }

    // Exits first: a position that should be gone must not wait behind entries.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (probes.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { sleeve: 'dip', openedSlot: slot, peak: 0n, committed: pos.cost_lamports, lastBuySlot: slot, exiting: false };
        held.set(mint, h);
      }
      if (h.exiting || hasPending(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint) ?? { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      if (value > h.peak) h.peak = value;
      const cost = Number(pos.cost_lamports);
      const v = Number(value);
      const peak = Number(h.peak);
      let exit = false;
      if (h.sleeve === 'ride') {
        if (cost > 0 && v <= cost * (1 - p.rideStopLoss)) exit = true;
        if (cost > 0 && peak >= cost * (1 + p.rideTrailArm) && v <= peak * (1 - p.rideTrailDrop)) exit = true;
        if (slot - h.openedSlot >= p.rideMaxHold) exit = true;
      } else {
        if (cost > 0 && v <= cost * (1 - p.dipStopLoss)) exit = true;
        if (cost > 0 && v >= cost * (1 + p.dipTakeProfit)) exit = true;
        if (cost > 0 && peak >= cost * (1 + p.dipTrailArm) && v <= peak * (1 - p.dipTrailDrop)) exit = true;
        if (slot - h.openedSlot >= p.dipMaxHold) exit = true;
      }
      if (c !== undefined) {
        if (c.devSold) exit = true;
        if (slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (flow(c, slot).net < -(h.sleeve === 'ride' ? p.rideFadeFlow : p.dipFadeFlow)) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      h.exiting = true;
    }

    // Probe closes: sell the whole probe as soon as its buy has landed.
    for (const mint of probes.keys()) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (hasPending(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      probes.set(mint, true);
    }

    // Entries and tranche adds on coins that traded this slot. Ride
    // candidates are served before dip candidates within the batch.
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    const candidates: { mint: Pubkey; sleeve: 'ride' | 'dip' }[] = [];
    for (const mint of traded) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (probes.has(mint)) continue;
      if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
      const h = held.get(mint);
      if (h !== undefined) {
        if (!h.exiting && slot - h.lastBuySlot >= p.addDelay) candidates.push({ mint, sleeve: h.sleeve });
        continue;
      }
      if (state.positions.has(mint)) continue;
      const price = curve.virtual_token_reserves === 0n ? 0 : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const sleeve = sleeveFor(c, slot, curve.real_quote_reserves, price);
      if (sleeve !== null) candidates.push({ mint, sleeve });
    }
    candidates.sort((a, b) => (a.sleeve === b.sleeve ? 0 : a.sleeve === 'ride' ? -1 : 1));
    for (const { mint, sleeve } of candidates) {
      if (orders.length >= cap) break;
      const c = coins.get(mint)!;
      const h = held.get(mint);
      const stake = sleeve === 'ride' ? p.rideStake : p.dipStake;
      if (h === undefined && open >= state.hello.caps.max_open_positions) continue;
      if (h !== undefined && h.committed >= stake) continue;
      let want = h === undefined ? stake : stake - h.committed;
      const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
      const amount = want < sizeCap ? want : sizeCap;
      if (amount < p.minBuy) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      free -= amount + tx;
      if (h === undefined) {
        held.set(mint, { sleeve, openedSlot: slot, peak: 0n, committed: amount, lastBuySlot: slot, exiting: false });
        if (sleeve === 'ride') c.rideEntries += 1;
        else c.dipEntries += 1;
        open += 1;
      } else {
        h.committed += amount;
        h.lastBuySlot = slot;
      }
    }

    // Guardrail pacing: one tiny probe at a time while the coin count lags.
    if (probes.size === 0 && firstTime !== null && orders.length < cap) {
      const elapsed = Math.min(p.windowSeconds, Math.max(0, lastTime - firstTime));
      const due = Math.ceil((p.targetCoins * elapsed) / p.windowSeconds);
      if (myCoins.size < due && open < state.hello.caps.max_open_positions) {
        for (const mint of traded) {
          if (myCoins.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
          if (hasPending(state, mint, 'buy')) continue;
          const c = coins.get(mint);
          const curve = state.curves.get(mint);
          if (c === undefined || curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < 5_000_000_000n) continue;
          if (slot - c.createSlot < 50) continue;
          const hi = windowHigh(c);
          const f = flow(c, slot);
          if (hi <= 0 || f.last < hi * 0.9) continue;
          const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          if (sizeCap < p.probeBuy) continue;
          if (free < p.probeBuy + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: p.probeBuy, max_slippage_bps: p.buySlippageBps });
          probes.set(mint, false);
          free -= p.probeBuy + tx;
          break;
        }
      }
    }
    return orders;
  };
}
