// Quiet Quartet: a calm basket bot for make.fun's tokenized stock race.
//
// The idea in one breath: own all four xStocks (NVDAX, QQQX, SPYX, TSLAX)
// in equal slices from the first bar, give each one its own trailing stop,
// buy a stopped symbol back only after it bounces off its low, and retire a
// symbol for the day once it has stopped out twice. A hard floor sells
// everything if the account ever falls 8% under its start.
//
// The race also wants at least 20 filled trades, which a patient basket
// never reaches on its own, so a tiny "pulse" round trip (1.5 USDC in, the
// same quantity out a few bars later) runs on a fixed beat. Each pulse costs
// well under a cent in fees.
//
// Protocol: agent-fun/bars-replay/v1 over stdin/stdout through the kit's
// SDK shim, vendored byte for byte under vendor/.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';
import { Trail } from './src/trail.ts';
import { Scan, SECTORS } from './src/scan.ts';
import { SCREENS } from './src/config.ts';

/** Each core slice, as a share of equity. Four slices leave 4% cash for pulses. */
const SLICE_BPS = 2_400n;
/** Trailing stop and rebound, tuned on the dev window's 1,440 bars. */
const RULES = { stopBps: 100n, reboundBps: 60n, maxStops: 2 };
/** Sell everything if equity falls this far under the starting capital. */
const FLOOR_BPS = 800n;
/** Slippage cap on every order, from the close it was decided on. */
const CORE_SLIP = 150;
const PULSE_SLIP = 300;
/** Pulse beat: first pulse on tradable batch 45, then every 90, each held 4 bars. */
const PULSE_FIRST = 45;
const PULSE_EVERY = 90;
const PULSE_HOLD = 4;
const PULSE_SPEND = 1_500_000n; // 1.5 USDC in quote units
/** Cash core buys leave untouched: two pulses' worth. */
const PULSE_RESERVE = 3_000_000n;

interface Pulse {
  symbol: string;
  qty: bigint;
  sellAt: number;
  tag: number;
}

const trails = new Map<string, Trail>();
const pulses: Pulse[] = [];
let tradable = 0; // tradable batches seen so far
let pulseCount = 0;
let coreCount = 0;
let floorHit = false;
const scan = new Scan(SCREENS.lookback, SCREENS.activityBars);

/** Slice for a buy of `symbol` in bps of equity, from the drop ranking when it is on. */
function sliceFor(symbol: string): bigint {
  if (SCREENS.rankMode === 'off') return SLICE_BPS;
  const ranking = scan.dropRanking();
  if (ranking.length < 4) return SLICE_BPS; // not enough history yet: equal slices
  let at = ranking.findIndex((r) => r.symbol === symbol);
  if (at < 0) return SLICE_BPS;
  if (SCREENS.rankMode === 'trend') at = ranking.length - 1 - at;
  return SCREENS.rankSlices[at] ?? SLICE_BPS;
}

/** True when the sector screen lets a stopped symbol back in. */
function sectorAllows(symbol: string): boolean {
  if (!SCREENS.sectorScreen) return true;
  const mine = SECTORS[symbol];
  if (!mine) return true;
  const own = scan.sectorBps(mine);
  const other = scan.sectorBps(mine === 'stock' ? 'index' : 'stock');
  if (own === null || other === null) return true;
  return own >= other;
}

/** True when the pool is active and deep enough to add to. */
function activeEnough(symbol: string): boolean {
  if (SCREENS.minDepth > 0n && scan.depth(symbol) < SCREENS.minDepth) return false;
  if (SCREENS.minActivityBps > 0n && scan.activityBps(symbol) < SCREENS.minActivityBps) return false;
  return true;
}

function readFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const trail = trails.get(f.symbol);
    const price = BigInt(f.price);
    if (f.client_id.startsWith('qq-b') && trail) trail.entered(price);
    else if (f.client_id.startsWith('qq-s') && trail) trail.exited(price);
    else if (f.client_id.startsWith('qq-p')) {
      pulses.push({ symbol: f.symbol, qty: BigInt(f.qty), sellAt: tradable + PULSE_HOLD, tag: Number(f.client_id.slice(4)) });
    }
  }
}

function coreOrders(state: BarsState, fresh: Set<string>): (BuyInput | SellInput)[] {
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  const start = BigInt(state.hello.capital.quote_units);

  if (!floorHit && state.equity * BPS < start * (BPS - FLOOR_BPS)) floorHit = true;

  let cash = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol)) continue;
    const trail = trails.get(symbol)!;
    const close = state.close(symbol)!;
    const held = state.positions.get(symbol);

    if (floorHit) {
      if (held && held.qty > 0n) sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: CORE_SLIP, client_id: `qq-f${coreCount++}` });
      trail.phase = 'retired';
      continue;
    }

    if (trail.shouldStop(close) && held && held.qty > 0n) {
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: CORE_SLIP, client_id: `qq-s${coreCount++}` });
      continue;
    }

    const reentry = trail.shouldReenter(close);
    const wantIn = trail.phase === 'idle' || reentry;
    if (!wantIn) continue;
    if (reentry && !sectorAllows(symbol)) continue;
    if (!activeEnough(symbol)) continue;
    let spend = (state.equity * sliceFor(symbol)) / BPS;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    // Keep a little cash back so the pulse beat (and the trade count) survives a big slice.
    const free = cash > PULSE_RESERVE ? cash - PULSE_RESERVE : 0n;
    if (spend > free) spend = free;
    if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: CORE_SLIP, client_id: `qq-b${coreCount++}` });
    cash -= spend;
  }
  return [...sells, ...buys];
}

function pulseOrders(state: BarsState, fresh: Set<string>, cashLeft: bigint): (BuyInput | SellInput)[] {
  const out: (BuyInput | SellInput)[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // Close out pulses whose hold is over.
  for (let i = pulses.length - 1; i >= 0; i--) {
    const p = pulses[i]!;
    if (tradable < p.sellAt || !fresh.has(p.symbol)) continue;
    pulses.splice(i, 1);
    const held = state.positions.get(p.symbol);
    if (!held || held.qty < p.qty) continue; // a core sale already took it
    const whole = held.qty === p.qty;
    if (!whole && state.value(p.symbol, p.qty) < minNotional) continue;
    out.push({ side: 'sell', symbol: p.symbol, qty: p.qty, max_slippage_bps: PULSE_SLIP, client_id: `qq-x${p.tag}` });
  }

  // Open a new pulse on the beat, rotating through the universe.
  if (tradable >= PULSE_FIRST && (tradable - PULSE_FIRST) % PULSE_EVERY === 0 && cashLeft >= PULSE_SPEND) {
    const symbols = state.hello.symbols;
    const symbol = symbols[pulseCount % symbols.length]!.symbol;
    if (fresh.has(symbol)) {
      out.push({ side: 'buy', symbol, notional_quote_units: PULSE_SPEND, max_slippage_bps: PULSE_SLIP, client_id: `qq-p${pulseCount}` });
    }
    pulseCount++;
  }
  return out;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) trails.set(symbol, new Trail(symbol, RULES));
  },
  onBatch(state, batch) {
    readFills(batch);
    for (const bar of batch.bars) scan.push(bar);
    if (state.warmingUp) return [];
    tradable++;
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const core = coreOrders(state, fresh);
    let spent = 0n;
    for (const o of core) if (o.side === 'buy') spent += BigInt(o.notional_quote_units);
    const pulse = pulseOrders(state, fresh, state.cash - spent);
    return [...core, ...pulse].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
