import { describe, expect, it } from 'vitest';
import type { Position } from './api';
import { summarize } from './portfolio';

const NOW = Date.parse('2026-12-31T00:00:00Z');
// 100 collateral, 500 size, so the open fee is 0.5 (all in 7 decimals)
const closed = (payout: string, daysAgo: number): Position => ({
  id: `${payout}-${daysAgo}`, trader: 'G', asset: 'XLM', direction: 'long', collateral: '1000000000', leverage: 5,
  notional: '5000000000', entry_price: '1000000', status: 'closed', close_reason: 'manual', close_price: '1000000', payout,
  take_profit: null, stop_loss: null, close_tx_hash: null, opened_at: '', closed_at: new Date(NOW - daysAgo * 86_400_000).toISOString(),
});

describe('summarize', () => {
  it('adds up the closed trades of the period, after fees', () => {
    const result = summarize([closed('1100000000', 1), closed('905000000', 2), closed('2000000000', 40)], 30, NOW);
    expect(result).toMatchObject({ trades: 2, winRate: 50, volume: 10_000_000_000n, best: 95_000_000n, worst: -100_000_000n });
    // oldest first, running total, starting from zero just before the first trade
    expect(result.points.map((p) => p.value)).toEqual([0, -10, -0.5]);
    expect(result.points[0]!.time).toBeLessThan(result.points[1]!.time);
  });

  it('keeps one point per second, which the chart requires', () => {
    const result = summarize([closed('1100000000', 1), closed('1100000000', 1)], null, NOW);
    expect(result.points.map((p) => p.value)).toEqual([0, 19]);
  });

  it('answers empty when nothing was closed', () => {
    expect(summarize([], null, NOW)).toEqual({ trades: 0, winRate: null, volume: 0n, best: null, worst: null, points: [] });
  });
});
