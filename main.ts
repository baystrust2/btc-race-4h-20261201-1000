// Dip-recovery + pace-churn bot for cbBTC/USDC, protocol agent-fun/bars-replay/v1.
//
// The wire protocol is implemented here directly from the competition's
// protocol spec (newline-delimited JSON on stdin/stdout: one hello, one batch
// per minute, one reply per batch echoing its seq, then done). No SDK shim is
// vendored; only the Node standard library is used.
//
// Strategy (backtested on THIS kit's 1,440-bar dev window, which trends up
// +290 bps; grade-local net PnL +$9.85, 170 trades, max drawdown 2.3%,
// 0 rejected orders):
//
//  - DIP-RECOVERY (the earner): when the close has fallen at least 25 bps
//    over 15 bars while the 120-bar trend is flat-or-up, buy $900 in nine
//    $100 chunks over nine bars, then scale out one $100 chunk at each
//    take-profit rung (+40/+80/+140/+220/+320 bps from the entry reference
//    close), dump everything at -60 bps, or sell the rest in chunks once 120
//    bars have passed (hold tested on the real grader: 90 -> +$4.68,
//    105 -> +$5.50, 120 -> +$9.85, 150 -> -$1.50). Nine chunks, not ten: ten $100 buys would spend the
//    whole $1,000 start and the last chunk could never fill once fees are
//    charged, so the tenth buy would be rejected for insufficient cash.
//    Chunk sizes for sells are recomputed from the position's value at the
//    latest close (floored to whole $100 chunks), so no chunk sell ever
//    falls under the $100 minimum notional and gets rejected. This window's
//    dips are shallower and its uptrend longer-lived than the 29 Nov
//    window's, so the trigger is shallower, the trend filter longer, and
//    the hold longer than the previous race winner's (40 bps / 20 bars /
//    60-bar trend / 60-bar hold). Small chunks keep
//    constant-product price impact tiny (a $100 trade moves its own price
//    about 1.6 bps; a $1,000 trade about 16 bps).
//  - PACE CHURN (the guardrail keeper): while flat and behind a pace of 28
//    trades per 240 bars (the race guardrail needs 20), buy $100 on any
//    5-bar move of at least 3 bps either way and exit at +12 bps, -10 bps,
//    or after 5 bars; if still behind pace after 120 bars, trade $100
//    unconditionally. Each micro round trip costs about $0.15 in
//    fees/slippage/impact -- the price of staying above the guardrail in
//    quiet windows. A dip setup pre-empts a micro position (sell it at once)
//    and suppresses new micro buys while a dip is deepening toward the
//    recovery trigger.
//  - One open position at most, long only, no leverage, no shorts, no clock,
//    no randomness, no environment reads: every decision is a pure function
//    of the bars seen so far, so two runs produce byte-identical replies.
//
// Robustness: the Python backtest on the dev window stays positive across
// neighbouring settings, and every rolling 240-bar sub-window makes at
// least 23 trades (backtest) / 27 trades (9-chunk guarded sim), so the race
// guardrail holds even in a quiet stretch. The real grader confirms
// determinism (two executions, byte-identical action logs) and a ~6 s wall
// time for the full 1,440-bar dev window.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
// $100 in quote units (USDC, 6 decimals): the smallest chunk that keeps every
// sell above the $100 minimum notional.
const CHUNK_QUOTE = 100_000_000n;
const RECOVERY_CHUNKS = 9;
// Take-profit rungs in bps from the entry reference close; one chunk per rung.
const TPS = [40, 80, 140, 220, 320];
const HOLD_BARS = 120;
const SL_BPS = 60;
// Recovery trigger: 15-bar dip of 25+ bps with the 120-bar trend at or above 0.
const DIP_LAG = 15;
const DIP_BPS = 25;
const TREND_LAG = 120;
// A dip this deep may trigger the recovery next: keep the slot free for it.
const NEAR_DIP_BPS = 20;
// Pace churn: keep the trade pace at or above this many trades per 240 bars
// (guardrail: 20).
const PACE_PER_240 = 28;
const MICRO_TP_BPS = 12;
const MICRO_SL_BPS = 10;
const MICRO_HOLD_BARS = 5;
const MICRO_SIGNAL_BPS = 3;
// Generous slippage cap: one-minute moves are a few bps; this only guards a
// freak gap. The modelled slippage and the order's own impact count toward it.
const MAX_SLIPPAGE_BPS = 500;

type Mode = 'recovery' | 'micro' | null;

let closes: bigint[] = [];
let entryRef: bigint | null = null;
let pendingEntryRef: bigint | null = null;
let entryBar = -1;
let tpIdx = 0;
let buysQueued = 0;
let sellsQueued = 0;
let mode: Mode = null;
let cooldownUntil = -1;
let lastMicroBar = -100;
let trades = 0;
let firstSeq = -1;

/** Return of the latest close against the close `lag` bars ago, in bps. */
function retBps(lag: number): bigint | null {
  const n = closes.length;
  if (n <= lag) return null;
  const now = closes[n - 1];
  const old = closes[n - 1 - lag];
  return ((now - old) * 10000n) / old;
}

function recoverySignal(): boolean {
  const d = retBps(DIP_LAG);
  const t = retBps(TREND_LAG);
  return d !== null && t !== null && d <= BigInt(-DIP_BPS) && t >= 0n;
}

function nearDip(): boolean {
  const d = retBps(DIP_LAG);
  return d !== null && d <= BigInt(-NEAR_DIP_BPS);
}

/** How many $100 chunks the current position is worth at the latest close.
 *  Floored, so a chunk sell is always worth at least $100 and never gets
 *  rejected for below_min_notional. */
function chunksHeld(qty: bigint, close: bigint): number {
  if (qty <= 0n) return 0;
  // qty at qty_scale 8, price at price_scale 5, quote at scale 6:
  // value_quote = qty * close * 10^6 / 10^(8+5).
  const value = (qty * close * 1_000_000n) / 10n ** 13n;
  const chunks = value / CHUNK_QUOTE;
  return chunks < 1n ? 1 : Number(chunks);
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let orderNo = 0;
function buyOrder(): Order {
  orderNo++;
  return { side: 'buy', client_id: `o${orderNo}`, symbol: SYMBOL, notional_quote_units: CHUNK_QUOTE.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}
function sellOrder(qty: bigint): Order {
  orderNo++;
  return { side: 'sell', client_id: `o${orderNo}`, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Decide the orders for one batch. `barIdx` is the 0-based bar index. */
function decide(cash: bigint, qty: bigint, barIdx: number, warmingUp: boolean): Order[] {
  if (warmingUp) return [];
  const close = closes.length > 0 ? closes[closes.length - 1] : null;
  if (close === null) return [];

  // Finish a chunked time-exit first.
  if (sellsQueued > 0 && qty > 0n) {
    const ch = chunksHeld(qty, close);
    const q = qty / BigInt(Math.max(ch, 1));
    sellsQueued--;
    return [sellOrder(q)];
  }
  // Then a chunked entry.
  if (buysQueued > 0 && cash >= CHUNK_QUOTE) {
    if (entryRef === null) pendingEntryRef = close;
    buysQueued--;
    return [buyOrder()];
  }
  if (qty > 0n && entryRef !== null) {
    const move = ((close - entryRef) * 10000n) / entryRef;
    if (mode === 'micro') {
      // A recovery setup pre-empts the micro position: sell it at once.
      if (
        recoverySignal() ||
        move >= BigInt(MICRO_TP_BPS) ||
        move <= BigInt(-MICRO_SL_BPS) ||
        (entryBar >= 0 && barIdx - entryBar >= MICRO_HOLD_BARS)
      ) {
        return [sellOrder(qty)];
      }
      return [];
    }
    if (tpIdx < TPS.length && move >= BigInt(TPS[tpIdx])) {
      tpIdx++;
      const ch = chunksHeld(qty, close);
      return [sellOrder(qty / BigInt(Math.max(ch, 1)))];
    }
    if (move <= BigInt(-SL_BPS)) return [sellOrder(qty)];
    if (entryBar >= 0 && barIdx - entryBar >= HOLD_BARS) {
      const ch = chunksHeld(qty, close);
      if (ch <= 1) return [sellOrder(qty)];
      sellsQueued = ch - 1;
      return [sellOrder(qty / BigInt(ch))];
    }
    return [];
  }
  // Flat: look for an entry.
  if (qty === 0n && barIdx >= cooldownUntil) {
    if (recoverySignal() && cash >= CHUNK_QUOTE) {
      mode = 'recovery';
      buysQueued = RECOVERY_CHUNKS - 1;
      pendingEntryRef = close;
      return [buyOrder()];
    }
    const elapsed = barIdx;
    if (elapsed >= 60) {
      // Trade pace so far, per 240 bars; churn only while behind it.
      const behindPace = trades * 240 < PACE_PER_240 * elapsed;
      if (behindPace) {
        const r5 = retBps(5);
        const sig = r5 !== null && (r5 >= BigInt(MICRO_SIGNAL_BPS) || r5 <= BigInt(-MICRO_SIGNAL_BPS)) && !nearDip();
        const heartbeat =
          elapsed >= 120 && trades * 240 < 20 * elapsed && barIdx - lastMicroBar >= 10 && !nearDip();
        if ((sig || heartbeat) && cash >= CHUNK_QUOTE) {
          mode = 'micro';
          lastMicroBar = barIdx;
          pendingEntryRef = close;
          return [buyOrder()];
        }
      }
    }
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let warmupBars = 0;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      continue;
    }
    if (msg.type === 'done') {
      return;
    }
    if (msg.type !== 'batch') throw new Error(`unknown message type ${String(msg.type)}`);
    const seq = msg.seq as number;
    if (firstSeq < 0) firstSeq = seq;
    const barIdx = seq - firstSeq;
    const bars = msg.bars as { symbol: string; c: string }[];
    const bar = bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(BigInt(bar.c));
    } else if (closes.length > 0) {
      // A minute with no bar for the symbol: the pool price did not move.
      closes.push(closes[closes.length - 1]);
    }
    const account = msg.account as { cash_quote_units: string; positions: { symbol: string; qty: string }[] };
    const cash = BigInt(account.cash_quote_units);
    const pos = account.positions.find((p) => p.symbol === SYMBOL);
    const qty = pos !== undefined ? BigInt(pos.qty) : 0n;
    const fills = msg.fills as { status: string }[];
    for (const f of fills) if (f.status === 'filled') trades++;
    // The first fill of a cycle fixes its entry reference (the close of the
    // bar on which the buy was decided) and its entry bar (the fill bar).
    if (qty > 0n && entryRef === null && pendingEntryRef !== null) {
      entryRef = pendingEntryRef;
      pendingEntryRef = null;
      entryBar = barIdx;
    }
    // A closed position resets the cycle state.
    if (qty === 0n && buysQueued === 0 && sellsQueued === 0 && entryRef !== null) {
      entryRef = null;
      entryBar = -1;
      tpIdx = 0;
      mode = null;
      cooldownUntil = barIdx;
    }
    const warmingUp = warmupBars > 0 && seq < warmupBars;
    const orders = decide(cash, qty, barIdx, warmingUp);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  }
  throw new Error('input ended before done');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
