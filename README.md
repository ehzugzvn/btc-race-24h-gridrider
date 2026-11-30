# GRID RIDER — btc-race-24h-20261130-0200

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/ehzugzvn/btc-race-24h-gridrider/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/ehzugzvn/btc-race-24h-gridrider/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A BTC trading bot for the make.fun bounty **"Race a BTC trading bot live for 24 hours"**.
It trades CBBTC (Coinbase Wrapped BTC) against USDC on 1-minute bars, starting
with $1,000 of paper money. TypeScript for Node 22, standard library only,
deterministic: no clock, no randomness, no environment.

## Strategy: trend + grid-in-flat, no baseline

Two legs, at most one of which fires per bar; the trend leg takes precedence.

**Trend leg** (only from bar k >= 60):

- **Entry** — flat, no cooldown, 60-bar return r60 > +50 bps **and** the close
  is a 60-bar new high (vs the previous 60 bars' highs, current bar excluded):
  buy all cash in 10 legs of $100 each.
- **Partial exit** — close >= entry average × 1.01: sell half the position in
  5 legs. Entry average is the volume-weighted cost blended from fills.
- **Trend exit** — sell everything in 5 legs when the close falls 1.5% below
  the peak since the position opened (trailing stop) or the hold reaches
  240 bars. Starts a 3-bar cooldown that blocks trend entries only.

**Grid leg** (only while |r60| < 30 bps):

- The first flat bar arms the grid level. A 30 bps dip from the level buys
  $100 in one leg; a 30 bps rise sells $100 in one leg (only if the position
  is worth >= $100). After a grid trade the level moves to the trade price.
- While |r60| >= 30 bps the grid is off and the level persists (not reset).
- The grid may add to or trim an open trend position; the entry average
  blends and the peak tracks the combined position.

Every order carries `max_slippage_bps = 200`. Buys are $100 notional legs;
sells are quantity legs in 1e8 units. Sell legs that would sum to the whole
tracked position sum to it exactly; no order is emitted for dust below $1.

## Layout

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, copied verbatim
- `LICENSE` — MIT
- `.makefun/owner.json` — wallet claim file
