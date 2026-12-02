// Market scan for the Quiet Quartet bot: the three screens a stock trader
// would ask for, rebuilt from what the replay actually sends.
//
//   drop ranking  -> each symbol's move over the last `lookback` closes, in
//                    bps, ranked from the biggest fall to the biggest rise
//   sector screen -> the four xStocks split into two groups, single stocks
//                    (NVDAX chips, TSLAX cars) and index ETFs (QQQX Nasdaq,
//                    SPYX S&P 500); a group's strength is its members' mean move
//   activity      -> the replay has no volume (every bar's v is null), so
//                    turnover is stood in for by how often the pool price moves
//                    (share of non-flat bars) and by the pool's USDC depth
//
// A P/E ratio is not here: the bars carry prices and pool depth only, and the
// bot runs with no network, so there is no earnings figure to divide by.
//
// Everything is bigint or integer math over the harness's raw values, so two
// runs over the same bars make the same decisions.

import { BPS, type Bar } from '../vendor/makefun-bars.ts';

export const SECTORS: Readonly<Record<string, 'stock' | 'index'>> = {
  NVDAX: 'stock',
  TSLAX: 'stock',
  QQQX: 'index',
  SPYX: 'index',
};

interface Track {
  closes: bigint[];
  /** 1 for a bar whose open, high, low and close differ somewhere, else 0. */
  moved: number[];
  depth: bigint;
}

export class Scan {
  readonly lookback: number;
  readonly activityBars: number;
  private readonly tracks = new Map<string, Track>();

  constructor(lookback: number, activityBars: number) {
    this.lookback = lookback;
    this.activityBars = activityBars;
  }

  /** Feed one bar of a symbol. */
  push(bar: Bar): void {
    let tr = this.tracks.get(bar.symbol);
    if (!tr) {
      tr = { closes: [], moved: [], depth: 0n };
      this.tracks.set(bar.symbol, tr);
    }
    tr.closes.push(BigInt(bar.c));
    if (tr.closes.length > this.lookback + 1) tr.closes.shift();
    const flat = bar.o === bar.h && bar.h === bar.l && bar.l === bar.c;
    tr.moved.push(flat ? 0 : 1);
    if (tr.moved.length > this.activityBars) tr.moved.shift();
    let depth = 0n;
    for (const d of bar.c_depth) {
      const v = BigInt(d);
      if (depth === 0n || v < depth) depth = v; // the shallowest hop limits a fill
    }
    tr.depth = depth;
  }

  /** Move over the lookback in bps (negative = fell), or null while history is short. */
  moveBps(symbol: string): bigint | null {
    const tr = this.tracks.get(symbol);
    if (!tr || tr.closes.length < this.lookback + 1) return null;
    const first = tr.closes[0]!;
    const last = tr.closes[tr.closes.length - 1]!;
    return ((last - first) * BPS) / first;
  }

  /**
   * Drop ranking: symbols with a full lookback, biggest fall first.
   * Ties break on the symbol name so the order never depends on map order.
   */
  dropRanking(): { symbol: string; moveBps: bigint }[] {
    const out: { symbol: string; moveBps: bigint }[] = [];
    for (const symbol of this.tracks.keys()) {
      const m = this.moveBps(symbol);
      if (m !== null) out.push({ symbol, moveBps: m });
    }
    out.sort((a, b) => (a.moveBps < b.moveBps ? -1 : a.moveBps > b.moveBps ? 1 : a.symbol < b.symbol ? -1 : 1));
    return out;
  }

  /** Mean move of a sector's members in bps, or null until all have history. */
  sectorBps(sector: 'stock' | 'index'): bigint | null {
    let sum = 0n;
    let n = 0n;
    for (const [symbol, s] of Object.entries(SECTORS)) {
      if (s !== sector) continue;
      const m = this.moveBps(symbol);
      if (m === null) return null;
      sum += m;
      n += 1n;
    }
    return n === 0n ? null : sum / n;
  }

  /** Share of recent bars where the pool price moved, in bps of the window. */
  activityBps(symbol: string): bigint {
    const tr = this.tracks.get(symbol);
    if (!tr || tr.moved.length === 0) return 0n;
    let moved = 0;
    for (const m of tr.moved) moved += m;
    return (BigInt(moved) * BPS) / BigInt(tr.moved.length);
  }

  /** Shallowest hop's USDC depth at the latest close, in raw units. */
  depth(symbol: string): bigint {
    return this.tracks.get(symbol)?.depth ?? 0n;
  }
}
