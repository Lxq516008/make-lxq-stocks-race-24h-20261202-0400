// Switches for the market screens in src/scan.ts. Each one was graded on the
// dev window with the kit's grade-local (see README for the numbers); the
// defaults below are the combination that kept the dev result best.

export interface Screens {
  /** Bars of history the drop ranking and sector screen look back over. */
  lookback: number;
  /**
   * Drop-ranking sizing for each buy:
   *   'off'   every slice is the same 24% of equity
   *   'dip'   the biggest faller gets the biggest slice (buy weakness)
   *   'trend' the biggest riser gets the biggest slice (follow strength)
   */
  rankMode: 'off' | 'dip' | 'trend';
  /** Slice sizes in bps of equity, by rank from first to fourth; they sum to 9,600. */
  rankSlices: readonly bigint[];
  /** Re-enter a stopped symbol only while its sector is not the weaker one. */
  sectorScreen: boolean;
  /** Bars the activity measure counts over. */
  activityBars: number;
  /** Skip a buy when fewer than this share of recent bars moved (bps; 0 = off). */
  minActivityBps: bigint;
  /** Skip a buy when the pool holds less USDC than this (raw units; 0 = off). */
  minDepth: bigint;
}

export const SCREENS: Screens = {
  lookback: 30,
  rankMode: 'trend', // dev window: +10.64 USDC vs +9.36 with 'off'; 'dip' made +7.21
  rankSlices: [3_000n, 2_600n, 2_200n, 1_800n],
  sectorScreen: false, // dev window: no gain at 30/60 bars, -0.83 USDC at 120
  activityBars: 30,
  minActivityBps: 0n, // dev window: 40% alone +0.34, but -1.01 on top of 'trend'
  minDepth: 500_000_000_000n, // 500,000 USDC: never binds on dev (shallowest 691k), a guard for a drained pool
};
