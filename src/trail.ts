// Per-symbol trailing-stop state for the Quiet Quartet bot.
//
// Each of the four xStocks walks through three states:
//   holding  -> we own it and track the highest close since the buy
//   resting  -> a stop fired; we track the lowest close since the sale and
//               buy back once price bounces off that low
//   retired  -> it stopped out too many times today; leave it alone
//
// All prices are the raw integer closes the harness sends, so every
// comparison is exact bigint math and two runs make the same decisions.

export type Phase = 'idle' | 'holding' | 'resting' | 'retired';

export interface TrailRules {
  /** Sell when the close falls this many bps under the peak since entry. */
  stopBps: bigint;
  /** Buy back when the close rises this many bps over the low since the stop. */
  reboundBps: bigint;
  /** How many stops a symbol may take before it is retired. */
  maxStops: number;
}

const BPS = 10_000n;

export class Trail {
  phase: Phase = 'idle';
  peak = 0n;
  low = 0n;
  stops = 0;

  readonly symbol: string;
  readonly rules: TrailRules;

  // Plain fields, not parameter properties: Node's type stripping only
  // accepts erasable TypeScript syntax.
  constructor(symbol: string, rules: TrailRules) {
    this.symbol = symbol;
    this.rules = rules;
  }

  /** A buy of this symbol filled at `price`. */
  entered(price: bigint): void {
    this.phase = 'holding';
    this.peak = price;
  }

  /** A sell of the whole position filled at `price`. */
  exited(price: bigint): void {
    this.stops += 1;
    if (this.stops >= this.rules.maxStops) {
      this.phase = 'retired';
      return;
    }
    this.phase = 'resting';
    this.low = price;
  }

  /** Feed a fresh close; true when a holding position should be sold now. */
  shouldStop(close: bigint): boolean {
    if (this.phase !== 'holding') return false;
    if (close > this.peak) this.peak = close;
    return close * BPS < this.peak * (BPS - this.rules.stopBps);
  }

  /** Feed a fresh close; true when a resting symbol should be bought back. */
  shouldReenter(close: bigint): boolean {
    if (this.phase !== 'resting') return false;
    if (close < this.low) this.low = close;
    return close * BPS > this.low * (BPS + this.rules.reboundBps);
  }
}
