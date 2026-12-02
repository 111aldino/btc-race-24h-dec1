// Steady Current — a conservative trend-hold bot for the CBBTC 1-minute race.
//
// Idea: BTC on 1-minute bars spends most of its time going nowhere (many bars are
// flat because the pool only moves when someone trades). A full-size round trip
// costs about 26-33 bps in fees, modelled slippage and price impact, so the bot
// only trades when a multi-hour uptrend is clearly in place and momentum agrees,
// then holds through the noise and leaves on a trailing stop, a hard stop, or
// the trend breaking. Fewer, bigger moves beat frequent small ones here.
//
// Rules (all on closes; the fill lands at the next bar's open):
//   - Trend: EMA(30) at least 0.2% above EMA(180), price above EMA(180), and
//     EMA(180) higher than it was 30 bars ago (the slow line itself is rising).
//     The 0.2% entry band keeps marginal crosses — the classic whipsaw — out.
//   - Momentum: the 30-bar rate of change is positive but not stretched
//     (between +0.05% and +1.20%), and price is not more than 0.8% above
//     EMA(30), so entries do not chase vertical spikes.
//   - Entry: trend + momentum, flat, cooldown over, not in the last 40 bars.
//     Size: 99% of cash. After an exit the bot waits 30 bars before it may
//     enter again.
//   - Exit (whole position): EMA(30) at least 0.15% below EMA(180) (the exit
//     band is the mirror of the entry band, so one wobble does not shake the
//     bot out), or value 1.2% under cost, or — once the peak close since entry
//     is at least 0.6% over the entry close — price 1.5% under that peak
//     (trailing stop).
//   - Slippage cap 100 bps on every order: fills further than 1% from the
//     deciding close are refused and the signal is simply re-evaluated next bar.
//   - Fallback: the race guardrail wants at least one filled trade, so if the
//     bot has never held a position by bar 1350 it buys 5% of equity once and
//     sells it 5 bars later (retrying if that buy is refused). On a window
//     where the trend rules trade, this never fires.
//
// Determinism: indicators run in float64 on + - * / only; no clock, no
// environment, no randomness. The same bars always give the same orders.

import { runBars, type Bar, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const EMA_FAST = 30;
const EMA_SLOW = 180;
const SLOW_SLOPE_BARS = 30;
const ENTRY_BAND = 0.002; // EMA fast at least 0.2% above EMA slow to enter
const EXIT_BAND = 0.0015; // EMA fast at least 0.15% below EMA slow to exit
const ROC_BARS = 30;
const ROC_MIN = 0.0005; // +0.05%
const ROC_MAX = 0.012; // +1.20%
const EXT_MAX = 0.008; // price at most 0.8% above EMA fast
const SIZE_BPS = 9900; // spend 99% of cash
const STOP_BPS = 120; // hard stop: value 1.2% under cost
const TRAIL_ARM = 0.006; // trailing arms once peak is 0.6% over entry close
const TRAIL_DROP = 0.015; // exit 1.5% under the peak close
const COOLDOWN_BARS = 30;
const NO_ENTRY_AFTER_SEQ = 1400;
const MAX_SLIPPAGE_BPS = 100;
const FALLBACK_SEQ = 1350; // no position ever held by here: place one small trade
const FALLBACK_SIZE_BPS = 500; // 5% of equity
const FALLBACK_HOLD_BARS = 5;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const fast: Ema = { span: EMA_FAST, warm: [], value: null };
const slow: Ema = { span: EMA_SLOW, warm: [], value: null };
const closes: number[] = [];
const slowHist: number[] = [];

/** Close that decided the pending buy, then the open position's entry/peak closes. */
let decideClose: number | null = null;
let entryClose: number | null = null;
let peakClose = 0;
/** Seq of the last exit order; entries wait out the cooldown from it. */
let lastExitSeq = -1000000;
/** Whether a position has ever shown up; the fallback trade wants one on the board. */
let everHeld = false;
/** Seq at which the fallback position is sold again, once its buy is sent. */
let fallbackExitSeq: number | null = null;

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  closes.push(c);
  step(fast, c);
  step(slow, c);
  if (slow.value !== null) slowHist.push(slow.value);
}

await runBars({
  onBatch(state, batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      pushBar(bar);
      fresh = true;
    }
    if (!fresh || state.warmingUp) return [];
    if (fast.value === null || slow.value === null) return [];
    if (closes.length <= ROC_BARS || slowHist.length <= SLOW_SLOPE_BARS) return [];

    const price = closes[closes.length - 1]!;
    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      everHeld = true;
      // Track the position from the first batch it shows up in, anchored on the
      // close that decided the buy (the fill lands at the next open).
      if (entryClose === null) {
        entryClose = decideClose ?? price;
        peakClose = entryClose;
      }
      if (price > peakClose) peakClose = price;

      // The fallback position leaves on schedule, whatever the trend says.
      if (fallbackExitSeq !== null && batch.seq >= fallbackExitSeq) {
        fallbackExitSeq = null;
        entryClose = null;
        decideClose = null;
        peakClose = 0;
        lastExitSeq = batch.seq;
        const order: OrderInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [order];
      }

      const value = state.value(SYMBOL, held.qty);
      const trendDown = fast.value < slow.value * (1 - EXIT_BAND);
      const stopped = value * 10000n <= held.cost * BigInt(10000 - STOP_BPS);
      const trailing =
        peakClose >= entryClose * (1 + TRAIL_ARM) && price <= peakClose * (1 - TRAIL_DROP);
      if (trendDown || stopped || trailing) {
        entryClose = null;
        decideClose = null;
        peakClose = 0;
        lastExitSeq = batch.seq;
        const order: OrderInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [order];
      }
      return [];
    }

    // Flat: stale entry markers mean the position was flattened or sold.
    entryClose = null;
    peakClose = 0;

    // Fallback: never held anything by FALLBACK_SEQ — place one small trade so
    // the entry meets the race guardrail, then sell it a few bars later. A
    // refused fallback buy (no position a couple of bars on) is retried.
    if (fallbackExitSeq !== null && batch.seq > fallbackExitSeq + 2 && !everHeld) {
      fallbackExitSeq = null;
    }
    if (!everHeld && fallbackExitSeq === null && batch.seq >= FALLBACK_SEQ) {
      const notional = (state.equity * BigInt(FALLBACK_SIZE_BPS)) / 10000n;
      const spend = notional < state.cash ? notional : state.cash;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        fallbackExitSeq = batch.seq + FALLBACK_HOLD_BARS;
        decideClose = price;
        const order: OrderInput = {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [order];
      }
    }

    if (batch.seq > NO_ENTRY_AFTER_SEQ) return [];
    if (batch.seq - lastExitSeq < COOLDOWN_BARS) return [];

    const slowThen = slowHist[slowHist.length - 1 - SLOW_SLOPE_BARS]!;
    const trendUp =
      fast.value > slow.value * (1 + ENTRY_BAND) && price > slow.value && slow.value > slowThen;
    if (!trendUp) return [];

    const roc = price / closes[closes.length - 1 - ROC_BARS]! - 1;
    if (roc < ROC_MIN || roc > ROC_MAX) return [];
    if (price > fast.value * (1 + EXT_MAX)) return [];

    const notional = (state.cash * BigInt(SIZE_BPS)) / 10000n;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    decideClose = price;
    const order: OrderInput = {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    return [order];
  },
});
