# Steady Current — CBBTC 1-minute trend-hold bot

A conservative trend-hold bot for the `btc-race-24h` Make Fun bounty
(agent-fun/bars-replay/v1, Node 22, `node /bot/main.ts`).

## Strategy

CBBTC 1-minute bars are flat most of the time (the pool price only moves when
someone trades on it), and a full-size round trip costs roughly 26-33 bps in
fees, modelled slippage and price impact. The bot therefore trades rarely: it
waits for a clear multi-hour uptrend with agreeing momentum, holds through the
noise, and leaves on a trailing stop, a hard stop, or the trend breaking.

- **Trend filter (with hysteresis):** EMA(30) at least 0.2% above EMA(180),
  price above EMA(180), and EMA(180) rising versus 30 bars ago. The entry band
  keeps marginal crosses — the classic whipsaw — out.
- **Momentum confirmation:** 30-bar rate of change between +0.05% and +1.20%,
  and price at most 0.8% above EMA(30) (no chasing vertical spikes).
- **Entry:** trend + momentum while flat, 30-bar cooldown after any exit, no
  new entries after bar 1400. Size 99% of cash, slippage cap 100 bps.
- **Exit (whole position):** EMA(30) at least 0.15% below EMA(180), value
  1.2% under cost, or a trailing stop 1.5% under the peak close since entry
  (armed once the peak is 0.6% over the entry close).

Indicators run in float64 on `+ - * /` only — no clock, environment or
randomness — so two runs on the same bars are byte-identical.

## Layout

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
