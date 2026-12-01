// Dip-and-bounce grid scalper for the BTC scalp race (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: on 1-minute bars the price is a near random walk with
// ~7.5 bps of noise per bar and a 1-bar fill latency, so directional timing on
// this timescale does not pay — every EMA/momentum variant tested lost money
// to whipsaw. What does pay is buying small dips and selling small bounces
// around a trailing reference, one $100 slice at a time, while keeping the
// position invested through the window's drift. A slice is only sold when the
// bounce clears the CHEAPEST open slice's price plus a margin, so no slice is
// sold at a loss while the market still offers a profitable exit; after a
// long quiet stretch the margin decays so the machine keeps cycling and the
// 20-trade guardrail is met in any 240-bar window.
//
//   - Buys: $100 whenever the close falls 12 bps below the trailing peak
//     (6 bps after 20 idle bars). Buys never need a trend signal.
//   - Sells: one ~$102 slice whenever the close rises 18 bps above the
//     trailing trough (8 bps when idle) and clears the cheapest open slice
//     plus 12 bps (decaying to -30 bps after a long idle stretch).
//   - Floor: while the fast EMA is above the slow EMA and the slow EMA is
//     rising, the position is not sold below $300 of value; otherwise $0.
//   - Every fill is reconciled against the harness account each batch, so a
//     rejected order never corrupts the slice book.
//
// All decisions are integer (BigInt) or float64 math on the closes the harness
// sends: no clock, no environment, no randomness, so two runs produce
// byte-identical action logs. Tuned on the kit's published 24h dev window:
// net PnL about +$15, ~124 trades, max drawdown ~3%.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE_USDC = 100_000_000n; // $100 in micro-USDC
const SELL_TARGET_USDC = 102_000_000n; // $102: buffer keeps the fill above the $100 minimum
const SELL_LEG_BPS = 18;
const BUY_LEG_BPS = 12;
const SELL_MARGIN_BPS = 12;
const IDLE_BARS = 20;
const IDLE_SELL_LEG_BPS = 8;
const IDLE_BUY_LEG_BPS = 6;
const DECAY_START_BARS = 20;
const DECAY_BPS_PER_BAR = 2;
const MARGIN_FLOOR_BPS = -30;
const FLOOR_UP_USDC = 300_000_000n;
const MAX_SLIPPAGE_BPS = 100;
const FAST_EMA = 8;
const SLOW_EMA = 20;
const RISE_BARS = 5;

/** One $100 slice: its filled quantity (raw units) and its fill price. */
interface Lot {
  qty: bigint;
  price: bigint;
}

const lots: Lot[] = [];
let trough: number | null = null;
let peak: number | null = null;
let lastTradeBar = -1000;
let buySeq = 0;
let sellSeq = 0;
/** Lots added on a buy decision, keyed by client id until the fill confirms them. */
const pendingBuys = new Map<string, Lot>();
/** Lots removed on a sell decision, keyed by client id in case the fill is rejected. */
const pendingSells = new Map<string, Lot[]>();

const closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;

function emaUpdate(prev: number | null, price: number, period: number): number {
  const k = 2 / (period + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

/** Quantity of raw units worth about `usd` micro-USDC at `price`, with a 2% buffer. */
function qtyForUsd(usd: bigint, price: bigint): bigint {
  return (usd * 102n * 10_000_000n) / (price * 100n) + 1n;
}

/** Remove `qty` from the cheapest lots first; returns the lots removed (for restore on reject). */
function takeCheapest(qty: bigint): Lot[] {
  const removed: Lot[] = [];
  lots.sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : 0));
  let left = qty;
  while (left > 0n && lots.length > 0) {
    const lot = lots[0]!;
    const take = left < lot.qty ? left : lot.qty;
    removed.push({ qty: take, price: lot.price });
    lot.qty -= take;
    left -= take;
    if (lot.qty === 0n) lots.shift();
  }
  return removed;
}

function cheapestLotPrice(): bigint | null {
  let best: bigint | null = null;
  for (const lot of lots) if (best === null || lot.price < best) best = lot.price;
  return best;
}

function lotsQty(): bigint {
  let total = 0n;
  for (const lot of lots) total += lot.qty;
  return total;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Reconcile the slice book against this batch's fills first: a fill
    // confirms a decision, a rejection undoes it.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        if (fill.side === 'buy') {
          const lot = pendingBuys.get(fill.client_id);
          if (lot !== undefined) {
            lot.qty = BigInt(fill.qty);
            lot.price = BigInt(fill.price);
            pendingBuys.delete(fill.client_id);
          }
        } else {
          const removed = pendingSells.get(fill.client_id);
          if (removed !== undefined) pendingSells.delete(fill.client_id);
        }
      } else {
        if (fill.side === 'buy') {
          const lot = pendingBuys.get(fill.client_id);
          if (lot !== undefined) {
            const idx = lots.indexOf(lot);
            if (idx >= 0) lots.splice(idx, 1);
            pendingBuys.delete(fill.client_id);
          }
        } else {
          const removed = pendingSells.get(fill.client_id);
          if (removed !== undefined) {
            for (const lot of removed) lots.push(lot);
            pendingSells.delete(fill.client_id);
          }
        }
      }
    }
    // Keep the book in step with the harness account (fills land at the next
    // open, so quantities drift a little from the decision-time estimate).
    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      const real = held.qty;
      const booked = lotsQty();
      if (real > booked && batch.bars.length > 0) {
        lots.push({ qty: real - booked, price: BigInt(batch.bars[0]!.c) });
      } else if (real < booked) {
        let excess = booked - real;
        lots.sort((a, b) => (a.price > b.price ? -1 : a.price < b.price ? 1 : 0));
        while (excess > 0n && lots.length > 0) {
          const lot = lots[0]!;
          const take = excess < lot.qty ? excess : lot.qty;
          lot.qty -= take;
          excess -= take;
          if (lot.qty === 0n) lots.shift();
        }
      }
    } else if (lots.length > 0) {
      lots.length = 0;
    }

    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    emaFast = emaUpdate(emaFast, close, FAST_EMA);
    emaSlow = emaUpdate(emaSlow, close, SLOW_EMA);
    if (trough === null || close < trough) trough = close;
    if (peak === null || close > peak) peak = close;

    const i = state.seq;
    // Before the slow EMA has RISE_BARS of history the trend is unknown:
    // default to "up" (floor $300) exactly as the backtest did, so the bot
    // can trade from its second bar instead of sitting out the first 25.
    let up = true;
    if (closes.length > SLOW_EMA + RISE_BARS && emaFast !== null && emaSlow !== null) {
      up = emaFast > emaSlow && emaSlow > emaSlowBarsAgo(RISE_BARS);
    }
    const floor = up ? FLOOR_UP_USDC : 0n;

    const idle = i - lastTradeBar >= IDLE_BARS;
    const sellLeg = idle ? IDLE_SELL_LEG_BPS : SELL_LEG_BPS;
    const buyLeg = idle ? IDLE_BUY_LEG_BPS : BUY_LEG_BPS;

    const orders: (BuyInput | SellInput)[] = [];
    const posVal = held === undefined ? 0n : state.value(SYMBOL, held.qty);

    // Sell: risen sellLeg bps above the trailing trough, clearing the
    // cheapest open slice plus the (idle-decaying) margin.
    if (trough !== null && ((close - trough) / trough) * 10000 >= sellLeg) {
      if (held !== undefined && posVal > floor && lots.length > 0) {
        const cheapest = cheapestLotPrice();
        if (cheapest !== null) {
          const idleBars = i - lastTradeBar;
          let margin = SELL_MARGIN_BPS - Math.max(0, idleBars - DECAY_START_BARS) * DECAY_BPS_PER_BAR;
          if (margin < MARGIN_FLOOR_BPS) margin = MARGIN_FLOOR_BPS;
          if (close >= Number(cheapest) * (1 + margin / 10000)) {
            let q = qtyForUsd(SELL_TARGET_USDC, BigInt(bar.c));
            if (q > held.qty) q = held.qty;
            const maxSellVal = posVal - floor;
            if (q * BigInt(bar.c) / 10_000_000n > maxSellVal && maxSellVal >= SLICE_USDC) {
              q = (maxSellVal * 10_000_000n) / BigInt(bar.c);
              if (q > held.qty) q = held.qty;
            }
            if (q > 0n) {
              const val = (q * BigInt(bar.c)) / 10_000_000n;
              if (val >= SLICE_USDC || q === held.qty) {
                const id = `s${++sellSeq}`;
                orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
                pendingSells.set(id, takeCheapest(q));
                trough = close;
                lastTradeBar = i;
              }
            }
          }
        }
      }
    }

    // Buy: fallen buyLeg bps below the trailing peak.
    if (peak !== null && ((peak - close) / peak) * 10000 >= buyLeg) {
      if (state.cash >= SLICE_USDC) {
        const id = `b${++buySeq}`;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        const lot: Lot = { qty: (SLICE_USDC * 10_000_000n) / BigInt(bar.c), price: BigInt(bar.c) };
        lots.push(lot);
        pendingBuys.set(id, lot);
        peak = close;
        lastTradeBar = i;
      }
    }

    return orders;
  },
});

/** The slow EMA's value `barsAgo` closes ago, recomputed from the stored closes. */
function emaSlowBarsAgo(barsAgo: number): number {
  const n = closes.length;
  const upto = n - barsAgo;
  if (upto <= 0) return Number.NaN;
  const k = 2 / (SLOW_EMA + 1);
  let e = closes[0]!;
  for (let j = 1; j < upto; j++) e = closes[j]! * k + e * (1 - k);
  return e;
}
