'use client';
import { AreaSeries, createChart, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useRef, type ReactNode } from 'react';
import type { PendingOrder, Pnl, Position } from '../lib/api';
import type { Tickers } from '../lib/binance';
import { ASSETS } from '../lib/config';
import { estimatePnl, openFee, percentOf, usd, usdShort } from '../lib/money';
import { summarize, type Point } from '../lib/portfolio';

const PERIODS = [['d7', '7d', 7], ['d30', '30d', 30], ['d90', '90d', 90], ['d180', '180d', 180], ['d365', '1y', 365], ['all', 'All', null]] as const;
const COLORS = { USDC: '#60a5fa', XLM: '#34d399', BTC: '#f59e0b', ETH: '#a78bfa', orders: '#94a3b8' };

const tone = (value: bigint) => (value < 0n ? 'red' : 'green');
const signed = (value: bigint) => `${value > 0n ? '+' : ''}${usd(value)}`;

function PnlChart({ points }: { points: Point[] }) {
  const box = useRef<HTMLDivElement>(null);
  const key = JSON.stringify(points); // redraw only when the trades change, not on every price tick
  useEffect(() => {
    const data: Point[] = JSON.parse(key);
    if (!data.length) return;
    const color = data.at(-1)!.value < 0 ? '#ef4444' : '#22c55e';
    const chart = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: '#94a3b8' },
      grid: { vertLines: { visible: false }, horzLines: { color: '#233047' } },
      timeScale: { timeVisible: true, borderColor: '#334155' },
      rightPriceScale: { borderColor: '#334155' },
    });
    chart.addSeries(AreaSeries, { lineColor: color, topColor: `${color}55`, bottomColor: `${color}05`, lineWidth: 2 })
      // the chart prints times as UTC, so shift them to show the trader's clock, as the table does
      .setData(data.map((p) => ({ time: (p.time - new Date(p.time * 1000).getTimezoneOffset() * 60) as UTCTimestamp, value: p.value })));
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [key]);

  return (
    <div className="pnlchart">
      <div ref={box} />
      {!points.length && <div className="empty">No closed trades in this period.</div>}
    </div>
  );
}

type Props = {
  balance: bigint | null;
  open: Position[];
  pending: PendingOrder[];
  closed: Position[];
  tickers: Tickers;
  pnl?: Pnl;
  period: keyof Pnl;
  onPeriod: (period: keyof Pnl) => void;
  children: ReactNode; // the positions, orders and history tables
};

export function Portfolio({ balance, open, pending, closed, tickers, pnl, period, onPeriod, children }: Props) {
  const margin = open.reduce((sum, p) => sum + BigInt(p.collateral), 0n);
  const unrealized = open.reduce((sum, p) => {
    const price = tickers[p.asset]?.price;
    return price === undefined ? sum : sum + estimatePnl(BigInt(p.notional), BigInt(p.entry_price), price, p.direction);
  }, 0n);
  // collateral and fee of limit orders sit in the contract until they fill or are cancelled
  const locked = pending.reduce((sum, o) => sum + BigInt(o.collateral) + openFee(BigInt(o.collateral) * BigInt(o.leverage)), 0n);
  const connected = balance !== null;
  const netWorth = connected ? balance + margin + locked + unrealized : null;
  const percent = margin > 0n ? ` (${percentOf(unrealized, margin)})` : '';
  const stats = summarize(closed, PERIODS.find(([key]) => key === period)![2], Date.now());
  const realized = pnl && BigInt(pnl[period]);

  const slices = connected
    ? [
        { name: 'USDC (free)', value: balance, color: COLORS.USDC },
        ...ASSETS.map((asset) => ({
          name: `${asset} margin`,
          value: open.filter((p) => p.asset === asset).reduce((sum, p) => sum + BigInt(p.collateral), 0n),
          color: COLORS[asset],
        })),
        { name: 'Open orders', value: locked, color: COLORS.orders },
      ].filter((slice) => slice.value > 0n)
    : [];
  const total = slices.reduce((sum, s) => sum + s.value, 0n);
  const row = (name: string, value: string, className?: string) => (
    <div className="kv"><span className="muted">{name}</span><strong className={className}>{value}</strong></div>
  );

  return (
    <main className="portfolio">
      <section className="panel card worth">
        <div className="label">Net worth</div>
        <div className="num">{netWorth === null ? '—' : usd(netWorth)} USDC</div>
        <div className="sub">{connected ? <><span className={tone(unrealized)}>{signed(unrealized)}{percent}</span> open PnL</> : 'Connect your wallet.'}</div>
      </section>
      <section className="panel card">
        <div className="label">Unrealized PnL</div>
        <div className={`num ${tone(unrealized)}`}>{connected ? signed(unrealized) : '—'}</div>
        <div className="sub">{margin > 0n ? `${percentOf(unrealized, margin)} on margin` : 'No open positions'}</div>
      </section>
      <section className="panel card">
        <div className="label">Wallet balance</div>
        <div className="num">{connected ? usd(balance) : '—'}</div>
        <div className="sub">Free to trade</div>
      </section>
      <section className="panel card">
        <div className="label">Margin in use</div>
        <div className="num">{connected ? usdShort(margin) : '—'}</div>
        <div className="sub">{open.length} open {open.length === 1 ? 'position' : 'positions'}</div>
      </section>

      <section className="panel realized">
        <div className="head">
          <h3>Realized PnL</h3>
          <div className="segments">
            {PERIODS.map(([key, name]) => <button key={key} className={`seg ${period === key ? 'active-sub' : ''}`} aria-pressed={period === key} onClick={() => onPeriod(key)}>{name}</button>)}
          </div>
        </div>
        <div className={`num ${realized === undefined ? '' : tone(realized)}`}>{realized === undefined ? '—' : signed(realized)} USDC</div>
        <PnlChart points={stats.points} />
      </section>

      <section className="panel side">
        <h3>Allocation</h3>
        <div className="alloc" aria-hidden="true">{slices.map((s) => <i key={s.name} style={{ flexGrow: Number(s.value), background: s.color }} />)}</div>
        {slices.length ? slices.map((s) => (
          <div key={s.name} className="kv">
            <span className="muted"><i className="dot" style={{ background: s.color }} />{s.name}</span>
            <strong>{usdShort(s.value)} · {Number((s.value * 100n) / total)}%</strong>
          </div>
        )) : <div className="sub">Nothing to show yet.</div>}
        <h3 className="stats">Trading stats</h3>
        {row('Closed trades', String(stats.trades))}
        {row('Win rate', stats.winRate === null ? '—' : `${stats.winRate}%`)}
        {row('Volume', usdShort(stats.volume))}
        {row('Best trade', stats.best === null ? '—' : signed(stats.best), stats.best === null ? undefined : tone(stats.best))}
        {row('Worst trade', stats.worst === null ? '—' : signed(stats.worst), stats.worst === null ? undefined : tone(stats.worst))}
      </section>

      {children}
    </main>
  );
}
