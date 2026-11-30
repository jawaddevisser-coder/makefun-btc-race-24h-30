// BTC 24h race bot: composite slow-trend core + small dip-buying overlay.
//
// Strategy (all decisions from the hello seed and the bar closes only; no clock,
// no environment, no randomness, so two runs on the same bars are byte-identical):
//   - Three slow trend signals share the position in thirds, each entered and
//     exited in two half-steps so a single leg produces several filled orders:
//       s1: EMA(60) vs EMA(240), stepped on z = (close - EMA240) / EMA240 in bps
//       s2: price vs EMA(120), stepped on the same z against EMA(120)
//       s3: Donchian breakout: close above the prior 120-bar high opens, close
//           below the prior 120-bar low closes
//     Step thresholds (bps): enter step 1 above +20, step 2 above +80; a
//     half position exits below +10, a full position holds until below -40
//     and then exits flat. The hysteresis band keeps the 1-minute
//     noise (about 7 bps stdev) from whipsawing the bot, while a multi-hour leg
//     of 1-2% moves every step.
//   - A small mean-reversion overlay: 15% of equity buys a deep dip
//     (z vs EMA240 below -100 bps) and sells it back once price recovers to
//     the EMA. It only fires on genuine wash-outs, never on ordinary chop.
//   - The target weight is the sum of the signals, capped at 100% of equity.
//     An order is sent only when the target moves at least 2% of equity, so
//     the bot never pays the ~26 bps round-trip cost on microstructure noise.
//   - No new buys once 1350 minutes (22.5h) have passed since the first bar:
//     a position opened that late cannot mature before the forced flatten at
//     the end of the window, so the bot flattens instead.
//   - Orders fill at the next bar's open; max_slippage_bps 100 bounds the move
//     from the latest close (the modelled slippage plus impact is ~13 bps).
//
// Protocol: agent-fun/bars-replay/v1. The bot answers every batch with exactly
// one reply echoing its seq, via the kit SDK shim in vendor/.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
// Minimum target move (fraction of equity) before an order is worth its cost.
const TRADE_STEP = 0.02;
// One USDC in quote units (the minimum buy notional / sell value).
const ONE_USDC = 1_000_000n;
// No new buys after this many minutes from the first bar of the window.
const NO_BUY_AFTER_MIN = 1350;
// EMA lengths (bars).
const FAST_LEN = 60;
const MID_LEN = 120;
const SLOW_LEN = 240;
// Two-step signal thresholds, in basis points of z (close vs its EMA).
const ON1_BPS = 20;
const ON2_BPS = 80;
const OFF1_BPS = 10;
const OFF2_BPS = -40;
// Donchian lookback (bars, prior bars only, current bar excluded).
const DONCHIAN_LEN = 120;
// Mean-reversion overlay: size and dip threshold (bps of z vs EMA240).
const MR_SIZE = 0.15;
const MR_TRIG_BPS = -100;

/** One signal's two-step state: 0 = flat, 1 = half in, 2 = fully in.
 *  Entry climbs one step at a time (+20 bps, then +80 bps). Exits are
 *  deliberately asymmetric by commitment: a half position is nimble and
 *  steps out below +10 bps, but a full position is sticky and only exits
 *  (all the way to flat) below -40 bps. A full position was entered on
 *  confirmed strength, so it is given room to ride a leg instead of being
 *  shaken out by the first pullback toward the EMA; the half position is
 *  the probe, and it is cut early. */
function twoStep(zBps: number, state: number): number {
  if (state === 0) return zBps > ON1_BPS ? 1 : 0;
  if (state === 1) {
    if (zBps > ON2_BPS) return 2;
    if (zBps < OFF1_BPS) return 0;
    return 1;
  }
  return zBps < OFF2_BPS ? 0 : 2;
}

// ---- one run's memory (bars only; never the clock, env or randomness) -------
// Declared before runBars: the callbacks close over these, and they must exist
// before the first batch arrives (a `let` below the await would be in its
// temporal dead zone when onBatch first runs).
let emaFast: number | null = null;
let emaMid: number | null = null;
let emaSlow: number | null = null;
let s1 = 0;
let s2 = 0;
let donchian = 0;
let mrOn = false;
const hist: number[] = [];
let firstT: number | null = null;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // CBBTC absent from this minute's batch.
    const close = Number(bar.c) / 1e5; // price_scale 5: USDC per cbBTC.
    if (!(close > 0) || !Number.isFinite(close)) return [];

    // ---- per-run memory is the module-level state above (bars only) ---------
    emaFast = emaFast === null ? close : emaFast + (2 / (FAST_LEN + 1)) * (close - emaFast);
    emaMid = emaMid === null ? close : emaMid + (2 / (MID_LEN + 1)) * (close - emaMid);
    emaSlow = emaSlow === null ? close : emaSlow + (2 / (SLOW_LEN + 1)) * (close - emaSlow);

    const zSlow = ((close - emaSlow) / emaSlow) * 10000;
    const zMid = ((close - emaMid) / emaMid) * 10000;

    // Donchian channel from the prior DONCHIAN_LEN closes (current bar excluded).
    if (hist.length >= DONCHIAN_LEN) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let i = hist.length - DONCHIAN_LEN; i < hist.length; i++) {
        const c = hist[i]!;
        if (c > hi) hi = c;
        if (c < lo) lo = c;
      }
      if (donchian === 0 && close > hi) donchian = 2;
      else if (donchian === 2 && close < lo) donchian = 0;
    }
    hist.push(close);

    // ---- the three trend signals, each worth a third of the position --------
    // s1: fast EMA above slow EMA, stepped on z vs the slow EMA. When the fast
    // EMA is below the slow one the signal can only be forced out (deep z).
    if (emaFast > emaSlow) s1 = twoStep(zSlow, s1);
    else if (zSlow < OFF2_BPS) s1 = 0;
    // s2: price vs the mid EMA, stepped on z vs the mid EMA.
    s2 = twoStep(zMid, s2);
    // s3 (Donchian) is updated above.

    // ---- small mean-reversion overlay on deep dips --------------------------
    if (mrOn) {
      if (zSlow > 0) mrOn = false;
    } else if (zSlow < MR_TRIG_BPS) {
      mrOn = true;
    }

    // ---- target weight ------------------------------------------------------
    let target = (s1 + s2 + donchian) / 6 + (mrOn ? MR_SIZE : 0);
    if (target > 1) target = 1;
    if (target < 0) target = 0;
    if (firstT === null) firstT = batch.t;
    const elapsedMin = (batch.t - firstT) / 60000;
    if (elapsedMin >= NO_BUY_AFTER_MIN) target = 0;

    // ---- current weight -----------------------------------------------------
    const equity = state.equity;
    if (equity <= 0n) return [];
    const pos = state.positions.get(SYMBOL);
    const posQty = pos === undefined ? 0n : pos.qty;
    const posValue = state.value(SYMBOL, posQty);
    const weight = Number(posValue) / Number(equity);

    // ---- trade only on a move worth its cost --------------------------------
    if (target > weight + TRADE_STEP) {
      let spend = BigInt(Math.floor((target - weight) * Number(equity)));
      if (spend > state.cash) spend = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (spend > room) spend = room;
      if (spend < ONE_USDC) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (target < weight - TRADE_STEP) {
      if (posQty <= 0n) return [];
      let sellQty: bigint;
      if (target <= 0) {
        sellQty = posQty;
      } else {
        // Sell the fraction (weight - target) / weight of the position.
        const num = BigInt(Math.round((weight - target) * 1e6));
        const den = BigInt(Math.round(weight * 1e6));
        sellQty = den > 0n ? (posQty * num) / den : posQty;
        if (sellQty <= 0n) return [];
        if (sellQty > posQty) sellQty = posQty;
        // A sell below 1 USDC is rejected unless it empties the position.
        if (sellQty < posQty && state.value(SYMBOL, sellQty) < ONE_USDC) sellQty = posQty;
      }
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
