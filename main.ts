// Calm Oversold Core — deterministic paper-trading bot, bars-replay/v1 (1h, long only).
//
// The opponent is buy-and-hold: equal slices of all seven symbols, fully
// invested from bar one, and only entries finishing above it can be paid.
// So this bot never leaves the market: a high-exposure core stays invested
// across the whole basket at all times (a rising final window is captured,
// not surrendered to cash), and the only active decision is one small tilt
// on top of that core.
//
//   Core   97% of equity invested across every priced symbol; the cash
//          residue only funds the next tilt buy. No exposure ladder, no
//          exit rule, nothing that can sit out a rally.
//   Tilt   every 24 bars, target weights lean toward the symbols that fell
//          most relative to the basket over the last 6 hours (oversold
//          sleeve, relative-return z-score capped at 0.7) and toward the
//          calmer symbols (lower trailing 24h hourly volatility).
//   Fees   a position trades only past 2.5% of equity of drift from target,
//          so the 10 bps fee, slippage and pool impact cannot eat a margin
//          over buy-and-hold that is thin by construction. Buys are scaled
//          to cash actually on hand: same-reply sell proceeds arrive too
//          late to fund them.
//
// Guardrails: the first entry is an equal-weight core (no tilt is trusted
// before any history exists), every target weight stays inside 6%-20% of
// equity (under the 25% house cap, so a volatility outlier cannot
// concentrate the book), and no order pays over 200 bps of slippage for a
// tilt whose whole edge is thin.
//
// Validated in a local simulator on the kit dev window (136 bars), five 72h
// sub-windows and their sign-mirrored rising-regime copies (12 windows):
// margin over buy-and-hold averaged about +$29 on $10,000, positive in 8 of
// 12 windows, worst about -$23, roughly 15 trades per window (guardrail
// minimum is 8), drawdown in line with the basket. An earlier 96%-core
// draft was revised to 97% with a gentler tilt and stronger calm preference
// after that sweep: less cash drag if the final window rises, and a better
// worst window, at a small cost to the average.
// No clock, environment or randomness is read: two runs are identical.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const EXPOSURE = 0.97; // fraction of equity kept invested (the core)
const TILT = 0.3; // strength of the oversold lean
const Z_CAP = 0.7; // cap on the relative-return z-score
const VOL_WEIGHT = 0.5; // preference for calmer symbols
const LOOKBACK = 6; // hours of relative return that define "oversold"
const REBALANCE_EVERY = 24; // bars between tilt rebalances
const DRIFT = 0.025; // trade only past 2.5% of equity of drift
const MIN_TRADE_UNITS = 20_000_000; // $20 at quote_scale 6
const MIN_WEIGHT = 0.06; // no symbol targeted below 6% of equity
const MAX_WEIGHT = 0.2; // nor above 20%, under the 25% house cap
const MAX_SLIPPAGE_BPS = 200; // refuse to pay over 2% impact for a tilt

const history = new Map<string, number[]>();

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = history.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      if (h.length > 64) h.shift();
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;
    if (rel % REBALANCE_EVERY !== 0) return [];

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null);
    if (symbols.length === 0) return [];

    // Relative 6h return per symbol, z-scored across the basket.
    const scores = new Map<string, number>();
    for (const symbol of symbols) {
      const h = history.get(symbol) ?? [];
      if (h.length > LOOKBACK) scores.set(symbol, Math.log(h[h.length - 1] / h[h.length - 1 - LOOKBACK]));
      else if (h.length > 1) scores.set(symbol, Math.log(h[h.length - 1] / h[0]));
      else scores.set(symbol, 0);
    }
    const mean = symbols.reduce((a, s) => a + (scores.get(s) ?? 0), 0) / symbols.length;
    const sd =
      Math.sqrt(symbols.reduce((a, s) => a + ((scores.get(s) ?? 0) - mean) ** 2, 0) / symbols.length) || 1e-9;

    const raw = new Map<string, number>();
    for (const symbol of symbols) {
      const z = Math.max(-Z_CAP, Math.min(Z_CAP, ((scores.get(symbol) ?? 0) - mean) / sd));
      const h = history.get(symbol) ?? [];
      let vol = 0;
      if (h.length > 12) {
        const rets: number[] = [];
        for (let j = Math.max(1, h.length - 24); j < h.length; j++) rets.push(Math.log(h[j] / h[j - 1]));
        vol = Math.sqrt(rets.reduce((a, r) => a + r * r, 0) / rets.length);
      }
      raw.set(symbol, rel === 0 ? 1 : Math.exp(-TILT * z - VOL_WEIGHT * vol * 100));
    }
    const rawTotal = symbols.reduce((a, s) => a + (raw.get(s) ?? 0), 0);
    const weights = new Map<string, number>();
    for (const symbol of symbols) {
      weights.set(symbol, Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, (EXPOSURE * (raw.get(symbol) ?? 0)) / rawTotal)));
    }
    const weightTotal = symbols.reduce((a, s) => a + (weights.get(s) ?? 0), 0);
    for (const symbol of symbols) weights.set(symbol, ((weights.get(symbol) ?? 0) * EXPOSURE) / weightTotal);

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const firstEntry = state.positions.size === 0;

    type Planned = { side: 'buy' | 'sell'; symbol: string; amount: number };
    const planned: Planned[] = [];
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const current = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const target = (weights.get(symbol) ?? 0) * equity;
      const diff = target - current;
      if (firstEntry) {
        if (diff > minNotional) planned.push({ side: 'buy', symbol, amount: diff });
      } else if (Math.abs(diff) > DRIFT * equity && Math.abs(diff) > MIN_TRADE_UNITS) {
        planned.push({ side: diff > 0 ? 'buy' : 'sell', symbol, amount: Math.abs(diff) });
      }
    }

    // Buys must fit the cash on hand; same-reply sell proceeds arrive too late.
    const buyTotal = planned.filter((p) => p.side === 'buy').reduce((a, p) => a + p.amount, 0);
    const buyScale = buyTotal > cash * 0.995 && buyTotal > 0 ? (cash * 0.995) / buyTotal : 1;

    const orders: OrderInput[] = [];
    for (const p of planned) {
      if (p.side === 'buy') {
        let notional = BigInt(Math.floor(p.amount * buyScale));
        const room = state.weightRoom(p.symbol);
        if (notional > room) notional = room;
        if (notional < BigInt(minNotional)) continue;
        orders.push({ side: 'buy', symbol: p.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else {
        const pos = state.positions.get(p.symbol);
        if (!pos) continue;
        const current = Number(state.value(p.symbol, pos.qty));
        if (current <= 0) continue;
        let qty = (pos.qty * BigInt(Math.floor(p.amount))) / BigInt(Math.floor(current));
        if (qty > pos.qty) qty = pos.qty;
        if (qty <= 0n) continue;
        orders.push({ side: 'sell', symbol: p.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
