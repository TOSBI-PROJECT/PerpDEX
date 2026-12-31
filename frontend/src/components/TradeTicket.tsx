'use client';
import { useEffect, useState } from 'react';
import type { Market } from '../lib/api';
import { acceptablePrice, checkTpSl, liquidationPrice, MIN_COLLATERAL, openFee, toUnits, type Direction, usd, usdShort } from '../lib/money';

export type Order = {
  type: 'market' | 'limit';
  direction: Direction;
  collateral: bigint;
  leverage: number;
  price: bigint; // market: the worst accepted price; limit: the limit price
  takeProfit: bigint | null;
  stopLoss: bigint | null;
};

type Props = {
  market?: Market;
  live?: bigint; // the price on the chart
  balance: bigint | null;
  connected: boolean;
  busy: boolean;
  onOpen: (order: Order) => void;
};

export function TradeTicket({ market, live, balance, connected, busy, onOpen }: Props) {
  const [type, setType] = useState<Order['type']>('market');
  const [direction, setDirection] = useState<Direction>('long');
  const [text, setText] = useState('100');
  const [limitText, setLimitText] = useState('');
  const [leverage, setLeverage] = useState(5);
  const [showTpSl, setShowTpSl] = useState(false);
  const [tp, setTp] = useState('');
  const [sl, setSl] = useState('');
  // a price belongs to one market
  useEffect(() => {
    setLimitText('');
    setTp('');
    setSl('');
  }, [market?.asset]);

  const collateral = toUnits(text);
  const notional = (collateral ?? 0n) * BigInt(leverage);
  const fee = openFee(notional);
  const oracle = market ? BigInt(market.price) : null;
  const decimals = market?.asset === 'XLM' ? 5 : 2;
  const stale = market !== undefined && Date.now() - Date.parse(market.price_time) > 600_000;
  const limit = toUnits(limitText);
  const entry = type === 'market' ? oracle : limit !== null && limit > 0n ? limit : null;
  // a limit order has no position yet, so there is nothing to attach TP / SL to
  const withTpSl = type === 'market' && showTpSl;
  const takeProfit = withTpSl && tp.trim() ? toUnits(tp) : null;
  const stopLoss = withTpSl && sl.trim() ? toUnits(sl) : null;
  const unreadable = withTpSl && ((tp.trim() && takeProfit === null) || (sl.trim() && stopLoss === null));

  // what this side of the market can still take
  const room = market ? BigInt(market.side_cap) - BigInt(market[direction]) : null;
  // shown only: a market order follows the chart, but fills at the oracle price
  const shownEntry = type === 'market' ? live ?? null : entry;

  const problem = !connected ? 'Connect your wallet first.'
    : type === 'market' && oracle === null ? 'No oracle price.'
    : type === 'market' && stale ? 'The oracle price is too old.'
    : entry === null ? 'Enter a limit price.'
    : collateral === null || collateral < MIN_COLLATERAL ? 'Collateral is at least $10 USDC.'
    : room !== null && notional > room ? 'Position is larger than the pool capacity.'
    : balance === null || balance < collateral + fee ? 'Not enough USDC for collateral and fee.'
    : unreadable ? 'Enter a price with at most 7 decimals.'
    : checkTpSl(entry, leverage, direction, takeProfit, stopLoss);

  function submit() {
    if (problem || collateral === null || entry === null || !market) return;
    const price = type === 'market' ? acceptablePrice(entry, direction, 'open') : entry;
    onOpen({ type, direction, collateral, leverage, price, takeProfit, stopLoss });
  }

  return (
    <section className="panel trade">
      <div className="kv"><h2>Place Order</h2><span className="tag" title="Each position risks only its own collateral.">Isolated</span></div>
      <div className="segments">
        {(['market', 'limit'] as const).map((name) => (
          <button key={name} className={`seg ${type === name ? 'active-sub' : ''}`} aria-pressed={type === name} onClick={() => setType(name)}>
            {name === 'market' ? 'Market' : 'Limit'}
          </button>
        ))}
      </div>
      <div className="segments">
        <button className={`seg ${direction === 'long' ? 'long' : ''}`} aria-pressed={direction === 'long'} onClick={() => setDirection('long')}>Long</button>
        <button className={`seg ${direction === 'short' ? 'short' : ''}`} aria-pressed={direction === 'short'} onClick={() => setDirection('short')}>Short</button>
      </div>
      <div className="kv muted"><span>Available collateral</span><span>{balance === null ? '—' : usd(balance)} USDC</span></div>
      {type === 'limit' && (
        <label className="field">
          <span className="muted">Limit price</span>
          <span className="amount"><input inputMode="decimal" value={limitText} onChange={(e) => setLimitText(e.target.value)} /></span>
        </label>
      )}
      <label className="field">
        <span className="muted">Collateral</span>
        <span className="amount"><input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} /> USDC</span>
      </label>
      <div className="kv"><label className="muted" htmlFor="leverage">Leverage</label><strong>{leverage}×</strong></div>
      <input id="leverage" type="range" min={1} max={20} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} />
      <div className="sub marks">
        {[1, 5, 10, 15, 20].map((value) => <span key={value} style={{ left: `calc(8px + (100% - 16px) * ${(value - 1) / 19})` }}>{value}×</span>)}
      </div>
      <button className="field" disabled={type === 'limit'} aria-expanded={withTpSl} onClick={() => setShowTpSl(!showTpSl)}>
        <span>TP / SL</span><span className="muted">{type === 'limit' ? 'Set after it fills' : 'Optional ▾'}</span>
      </button>
      {withTpSl && (
        <>
          <label className="field"><span className="muted">Take profit</span><span className="amount"><input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /></span></label>
          <label className="field"><span className="muted">Stop loss</span><span className="amount"><input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} /></span></label>
        </>
      )}
      <div className="summary">
        <h3>Order summary</h3>
        <div className="kv"><span className="muted">Position size</span><span>{usdShort(notional)} USDC</span></div>
        <div className="kv"><span className="muted">Pool capacity</span><span>{room === null ? '—' : usd(room > 0n ? room : 0n)} USDC</span></div>
        <div className="kv"><span className="muted">Entry price</span><span>{shownEntry === null ? '—' : usd(shownEntry, decimals)}</span></div>
        <div className="kv"><span className="muted">Liq. price</span><span className="liq">{shownEntry === null ? '—' : usd(liquidationPrice(shownEntry, leverage, direction), decimals)}</span></div>
        <div className="kv"><span className="muted">Fee (0.1%)</span><span>{usd(fee)} USDC</span></div>
      </div>
      <button className={`cta ${direction}`} disabled={busy || problem !== null} onClick={submit}>{type === 'market' ? 'Open' : 'Place limit'} {direction}</button>
      <div className="warning">{problem ?? (takeProfit !== null || stopLoss !== null ? 'TP / SL needs a second signature.' : null)}</div>
    </section>
  );
}
