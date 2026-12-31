'use client';
import { useEffect, useRef, useState } from 'react';
import type { Position } from '../lib/api';
import { checkTpSl, format, toUnits, usdShort, estimatePnl, percentOf } from '../lib/money';

type Props = { position: Position; price?: bigint; onSave: (tp: bigint | null, sl: bigint | null) => void; onCancel: () => void };

// The contract stores exactly what is sent, so both fields start filled; an empty one clears it.
const initial = (value: string | null) => (value === null ? '' : format(value, 7).replace(/,/g, ''));

export function TpSlDialog({ position, price, onSave, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tp, setTp] = useState(() => initial(position.take_profit));
  const [sl, setSl] = useState(() => initial(position.stop_loss));
  useEffect(() => { dialog.current?.showModal(); }, []);

  const takeProfit = tp.trim() ? toUnits(tp) : null;
  const stopLoss = sl.trim() ? toUnits(sl) : null;
  const invalid = (tp.trim() && takeProfit === null) || (sl.trim() && stopLoss === null);
  const problem = invalid ? 'Enter a price with at most 7 decimals.'
    : checkTpSl(BigInt(position.entry_price), position.leverage, position.direction, takeProfit, stopLoss);

  const decimals = position.asset === 'XLM' ? 5 : 2;
  const details = [
    ['Position', `${position.asset} ${position.direction === 'long' ? 'Long' : 'Short'} ${position.leverage}×`],
    ['Size', `${usdShort(position.notional)} USDC`],
    ['Entry price', usdShort(position.entry_price, decimals)],
    ['Current price', price === undefined ? '—' : usdShort(price, decimals)],
  ];

  // what the position would make or lose if the price got there, before fees
  const estimate = (label: string, trigger: bigint | null) => {
    if (trigger === null) return null;
    const value = estimatePnl(BigInt(position.notional), BigInt(position.entry_price), trigger, position.direction);
    return (
      <div className="kv sub">
        <span>{label}</span>
        <strong className={value < 0n ? 'red' : 'green'}>{value > 0n ? '+' : ''}{usdShort(value)} ({percentOf(value, BigInt(position.collateral)).replace('.00%', '%')})</strong>
      </div>
    );
  };

  return (
    <dialog ref={dialog} className="panel close-dialog" onClose={onCancel} aria-label="Set TP / SL">
      <div className="dialog-head">
        <h3>Set TP / SL</h3>
        <button aria-label="Dismiss" onClick={onCancel}>✕</button>
      </div>
      {details.map(([name, value]) => <div key={name} className="kv"><span className="muted">{name}</span><strong>{value}</strong></div>)}
      <label className="field"><span className="muted">Take profit</span><span className="amount"><input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /> USD</span></label>
      {estimate('Est. profit at TP', takeProfit)}
      <label className="field"><span className="muted">Stop loss</span><span className="amount"><input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} /> USD</span></label>
      {estimate('Est. loss at SL', stopLoss)}
      <div className="warning" role="alert">{problem}</div>
      <div className="segments">
        <button className="seg" onClick={onCancel}>Cancel</button>
        <button className="seg active-sub" disabled={problem !== null} onClick={() => onSave(takeProfit, stopLoss)}>Save</button>
      </div>
    </dialog>
  );
}
