// GRID RIDER — variant C for btc-race-24h-20261130-0200.
// Trend + grid-in-flat, no baseline. Trades CBBTC on 1-minute bars with
// $1,000 paper. Deterministic: no clock, no randomness, no environment.
// Stdlib only; speaks agent-fun/bars-replay/v1 via ./vendor/makefun-bars.ts.
//
// Trend leg (k >= 60): 60-bar return r60 > +50 bps AND a 60-bar new high
// buys all cash in $100 legs; +1% over the volume-weighted entry average
// sells half in 5 legs; a 1.5% trailing stop from the peak, or a 240-bar
// hold, sells everything in 5 legs and starts a 3-bar entry cooldown.
// Grid leg (only while |r60| < 30 bps): the first flat bar arms gridLast;
// a 30 bps dip from it buys $100, a 30 bps rise sells $100, and the level
// then moves to the trade price. While |r60| >= 30 bps the grid is off
// and gridLast persists. The grid may add to / trim a trend position;
// entry average blends and the peak tracks the combined position.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIPPAGE_BPS = 200;
const LEG_NOTIONAL = 100_000_000n; // $100 in quote units (1e6 per USDC)
const MICRO = 1_000_000; // quote units per USDC
const SATS = 100_000_000; // qty units per BTC (qty_scale 8)
const PRICE_SCALE = 100_000; // raw price units per USDC (price_scale 5)
const GRID_NOTIONAL_NUM = 1_000_000_000_000_000n; // $100 of BTC in qty units: 1e15 / closeRaw
const MIN_LEG_USD = 1; // never emit a sell leg worth less than $1 (dust)

// --- tracked state ---------------------------------------------------------
const closes: number[] = []; // raw closes (price_scale 5), one per CBBTC bar
const highs: number[] = []; // raw highs, same indexing as closes
let entryAvg = 0; // USD per BTC, volume-weighted avg cost; 0 when flat
let peak = 0; // highest raw close since the (combined) position opened
let holdBars = 0; // bars since the position opened
let cooldown = 0; // bars of trend-entry block left (3 after a trend exit)
let gridLast: number | null = null; // raw close of the last grid level
let partialled = false; // the +1% half-exit already fired for this position
let prevPosQty = 0n; // tracked position in qty units, before this batch

function buyLegs(n: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (let i = 0; i < n; i++) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

// Split a total sell quantity into `legs` orders that sum EXACTLY to it
// (the remainder from integer division goes one unit each to the first legs).
function sellLegs(totalQty: bigint, legs: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (totalQty <= 0n || legs <= 0) return orders;
  const base = totalQty / BigInt(legs);
  let rest = totalQty % BigInt(legs);
  for (let i = 0; i < legs; i++) {
    let q = base;
    if (rest > 0n) {
      q += 1n;
      rest -= 1n;
    }
    if (q <= 0n) continue;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

// Fold this batch's fills into the tracked entry average. Buys blend the
// volume-weighted cost; sells leave it unchanged; emptying resets it.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (qty <= 0n) continue;
    if (fill.side === 'buy') {
      const notionalUsd = Number(BigInt(fill.notional_quote_units)) / MICRO;
      const newQty = prevPosQty + qty;
      const prevBtc = Number(prevPosQty) / SATS;
      const newBtc = Number(newQty) / SATS;
      entryAvg = (prevBtc * entryAvg + notionalUsd) / newBtc;
      prevPosQty = newQty;
    } else {
      prevPosQty -= qty;
      if (prevPosQty <= 0n) {
        prevPosQty = 0n;
        entryAvg = 0;
        peak = 0;
        holdBars = 0;
        partialled = false;
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    applyFills(batch);

    const cashUsd = Number(BigInt(batch.account.cash_quote_units)) / MICRO;
    const pos = batch.account.positions[0];
    const posQty = pos === undefined ? 0n : BigInt(pos.qty);
    prevPosQty = posQty;
    if (posQty === 0n) {
      entryAvg = 0;
      peak = 0;
      holdBars = 0;
      partialled = false;
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = Number(BigInt(bar.c));
    const highRaw = Number(BigInt(bar.h));
    closes.push(closeRaw);
    highs.push(highRaw);
    const k = closes.length - 1;
    if (posQty > 0n) {
      if (closeRaw > peak) peak = closeRaw;
      holdBars += 1;
    }

    // Never trade during warm-up, and never on trend/grid rules before k 60.
    if (state.warmingUp) return [];
    if (k < 60) return [];

    const r60 = closes[k] / closes[k - 60] - 1;
    // New high vs the PREVIOUS 60 bars' highs (the current bar excluded).
    let prevHigh = 0;
    for (let i = k - 60; i < k; i++) {
      if (highs[i] > prevHigh) prevHigh = highs[i];
    }
    const newHigh = closeRaw >= prevHigh;
    const closeUsd = closeRaw / PRICE_SCALE;

    let orders: OrderInput[] = [];
    let exited = false;

    // ---- trend leg (takes precedence; grid does not fire on a trend bar) --
    if (posQty === 0n) {
      if (cooldown === 0 && r60 > 0.005 && newHigh) {
        const n = Math.min(10, Math.floor(cashUsd / 100));
        if (n > 0) orders = buyLegs(n);
      }
    } else if (closeRaw < peak * 0.985 || holdBars >= 240) {
      // Trend exit: sell ALL in 5 legs summing exactly to posQty.
      const legUsd = (Number(posQty) * closeRaw) / 1e13 / 5;
      if (legUsd < MIN_LEG_USD) {
        // Legs would be dust: one order emptying the position instead.
        orders = [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: SLIPPAGE_BPS }];
      } else {
        orders = sellLegs(posQty, 5);
      }
      cooldown = 3;
      exited = true;
      entryAvg = 0;
      peak = 0;
      holdBars = 0;
      partialled = false;
    } else if (!partialled && entryAvg > 0 && closeUsd >= entryAvg * 1.01) {
      // Partial exit: sell HALF the position in 5 legs.
      const half = posQty / 2n;
      const legUsd = (Number(half) * closeRaw) / 1e13 / 5;
      if (legUsd >= MIN_LEG_USD) {
        orders = sellLegs(half, 5);
        partialled = true;
      }
    }

    // ---- grid leg (only while |r60| < 30 bps; off otherwise, level kept) --
    if (orders.length === 0 && Math.abs(r60) < 0.003) {
      if (gridLast === null) {
        gridLast = closeRaw;
      } else if (closeRaw <= gridLast * 0.997 && cashUsd >= 100) {
        gridLast = closeRaw;
        orders = buyLegs(1);
      } else if (closeRaw >= gridLast * 1.003) {
        const posUsd = (Number(posQty) * closeRaw) / 1e13;
        if (posUsd >= 100) {
          let qty = GRID_NOTIONAL_NUM / BigInt(closeRaw);
          if (qty > posQty) qty = posQty;
          if (qty > 0n && (Number(qty) * closeRaw) / 1e13 >= MIN_LEG_USD) {
            gridLast = closeRaw;
            orders = [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS }];
          }
        }
      }
    }

    // Cooldown decrements by 1 each bar; the exit bar itself is exempt so
    // a cooldown of 3 blocks the next 3 bars' trend entries.
    if (cooldown > 0 && !exited) cooldown -= 1;
    return orders;
  },
});
