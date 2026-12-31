import type { Position } from './api';
import { openFee, UNIT } from './money';

export type Point = { time: number; value: number };

// Realized results of the positions closed in the last `days` (null: ever). Same net as GET /pnl.
export function summarize(closed: Position[], days: number | null, now: number) {
  const since = days === null ? 0 : now - days * 86_400_000;
  const trades = closed
    .filter((p) => p.closed_at && p.payout !== null && Date.parse(p.closed_at) >= since)
    .sort((a, b) => a.closed_at!.localeCompare(b.closed_at!));
  const results = trades.map((p) => BigInt(p.payout!) - BigInt(p.collateral) - openFee(BigInt(p.notional)));

  const points: Point[] = [];
  let total = 0n;
  trades.forEach((p, i) => {
    total += results[i]!;
    const time = Math.floor(Date.parse(p.closed_at!) / 1000);
    if (!points.length) points.push({ time: time - 1, value: 0 });
    if (points.at(-1)!.time === time) points.pop();
    points.push({ time, value: Number(total) / Number(UNIT) });
  });

  return {
    trades: trades.length,
    winRate: trades.length ? Math.round((results.filter((r) => r > 0n).length * 100) / trades.length) : null,
    volume: trades.reduce((sum, p) => sum + BigInt(p.notional), 0n),
    best: results.length ? results.reduce((a, b) => (b > a ? b : a)) : null,
    worst: results.length ? results.reduce((a, b) => (b < a ? b : a)) : null,
    points,
  };
}
