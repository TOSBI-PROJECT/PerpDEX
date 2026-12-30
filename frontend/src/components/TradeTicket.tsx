'use client';
import { useState } from 'react';
import type { Market } from '../lib/api';
import { acceptablePrice, checkTpSl, format, liquidationPrice, MIN_COLLATERAL, openFee, toUnits, type Direction } from '../lib/money';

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
  balance: bigint | null;
  connected: boolean;
  busy: boolean;
  onOpen: (order: Order, summary: string) => void;
};

export function TradeTicket({ market, balance, connected, busy, onOpen }: Props) {
  const [type, setType] = useState<Order['type']>('market');
  const [direction, setDirection] = useState<Direction>('long');
  const [text, setText] = useState('100');
  const [limitText, setLimitText] = useState('');
  const [leverage, setLeverage] = useState(5);
  const [showTpSl, setShowTpSl] = useState(false);
  const [tp, setTp] = useState('');
  const [sl, setSl] = useState('');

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

  const problem = !connected ? 'Connect your wallet first.'
    : type === 'market' && oracle === null ? 'No oracle price.'
    : type === 'market' && stale ? 'The oracle price is too old.'
    : entry === null ? 'Enter a limit price.'
    : collateral === null || collateral < MIN_COLLATERAL ? 'Collateral is at least 10 tUSDC.'
    : market && notional > BigInt(market.side_cap) ? 'Position is larger than the market cap.'
    : balance === null || balance < collateral + fee ? 'Not enough tUSDC for collateral and fee.'
    : unreadable ? 'Enter a price with at most 7 decimals.'
    : checkTpSl(entry, leverage, direction, takeProfit, stopLoss);

  // a long limit above the market (or a short one below it) fills right away
  const fillsNow = type === 'limit' && entry !== null && oracle !== null && (direction === 'long' ? oracle <= entry : oracle >= entry);

  function submit() {
    if (problem || collateral === null || entry === null || !market) return;
    const price = type === 'market' ? acceptablePrice(entry, direction, 'open') : entry;
    onOpen({ type, direction, collateral, leverage, price, takeProfit, stopLoss }, [
      `${type === 'market' ? 'Open' : 'Place limit'} ${direction} ${market.asset} ${leverage}x`,
      `Collateral ${format(collateral)} tUSDC, size ${format(notional)} tUSDC, fee ${format(fee)} tUSDC`,
      type === 'market'
        ? `Oracle price ${format(entry, decimals)}, refused beyond ${format(price, decimals)}`
        : `Fills when the oracle price reaches ${format(price, decimals)}${fillsNow ? ' (that is already true)' : ''}`,
      ...(takeProfit !== null || stopLoss !== null ? ['TP / SL needs a second signature.'] : []),
    ].join('\n'));
  }

  return (
    <section className="panel trade">
      <h2>Place Order</h2>
      <div className="segments">
        <button className={`seg ${direction === 'long' ? 'long' : ''}`} aria-pressed={direction === 'long'} onClick={() => setDirection('long')}>Long</button>
        <button className={`seg ${direction === 'short' ? 'short' : ''}`} aria-pressed={direction === 'short'} onClick={() => setDirection('short')}>Short</button>
      </div>
      <div className="segments">
        {(['market', 'limit'] as const).map((name) => (
          <button key={name} className={`seg ${type === name ? 'active-sub' : ''}`} aria-pressed={type === name} onClick={() => setType(name)}>
            {name === 'market' ? 'Market' : 'Limit'}
          </button>
        ))}
      </div>
      <div className="kv muted"><span>Available collateral</span><span>{balance === null ? '—' : format(balance)} tUSDC</span></div>
      {type === 'limit' && (
        <label className="field">
          <span className="muted">Limit price</span>
          <span className="amount"><input inputMode="decimal" value={limitText} placeholder={oracle === null ? '' : format(oracle, decimals).replace(/,/g, '')} onChange={(e) => setLimitText(e.target.value)} /></span>
        </label>
      )}
      <label className="field">
        <span className="muted">Collateral</span>
        <span className="amount"><input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} /> tUSDC</span>
      </label>
      <div className="kv"><label className="muted" htmlFor="leverage">Leverage</label><strong>{leverage}×</strong></div>
      <input id="leverage" type="range" min={1} max={20} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} />
      <div className="kv sub"><span>1×</span><span>5×</span><span>10×</span><span>20×</span></div>
      <div className="field"><span className="muted">Position size</span><strong>{format(notional)} tUSDC</strong></div>
      <div className="kv"><span className="muted">{type === 'market' ? 'Est. execution price (oracle)' : 'Oracle price now'}</span><span>{oracle === null ? '—' : format(oracle, decimals)}</span></div>
      <div className="kv"><span className="muted">Est. liquidation price</span><span>{entry === null ? '—' : format(liquidationPrice(entry, leverage, direction), decimals)}</span></div>
      <div className="kv"><span className="muted">Open fee (0.1%)</span><span>{format(fee)} tUSDC</span></div>
      <button className="field" disabled={type === 'limit'} aria-expanded={withTpSl} onClick={() => setShowTpSl(!showTpSl)}>
        <span>TP / SL</span><span className="muted">{type === 'limit' ? 'Set after it fills' : 'Optional ▾'}</span>
      </button>
      {withTpSl && (
        <>
          <label className="field"><span className="muted">Take profit</span><span className="amount"><input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /></span></label>
          <label className="field"><span className="muted">Stop loss</span><span className="amount"><input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} /></span></label>
        </>
      )}
      <button className={`cta ${direction}`} disabled={busy || problem !== null} onClick={submit}>Review {direction} order</button>
      <div className="warning">{problem ?? 'Your wallet asks you to sign before anything is sent.'}</div>
    </section>
  );
}
