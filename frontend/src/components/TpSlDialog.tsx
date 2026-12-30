'use client';
import { useEffect, useRef, useState } from 'react';
import type { Position } from '../lib/api';
import { checkTpSl, format, toUnits } from '../lib/money';

type Props = { position: Position; onSave: (tp: bigint | null, sl: bigint | null) => void; onCancel: () => void };

// The contract stores exactly what is sent, so both fields start filled; an empty one clears it.
const initial = (value: string | null) => (value === null ? '' : format(value, 7).replace(/,/g, ''));

export function TpSlDialog({ position, onSave, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tp, setTp] = useState(() => initial(position.take_profit));
  const [sl, setSl] = useState(() => initial(position.stop_loss));
  useEffect(() => { dialog.current?.showModal(); }, []);

  const takeProfit = tp.trim() ? toUnits(tp) : null;
  const stopLoss = sl.trim() ? toUnits(sl) : null;
  const invalid = (tp.trim() && takeProfit === null) || (sl.trim() && stopLoss === null);
  const problem = invalid ? 'Enter a price with at most 7 decimals.'
    : checkTpSl(BigInt(position.entry_price), position.leverage, position.direction, takeProfit, stopLoss);

  return (
    <dialog ref={dialog} className="panel" onClose={onCancel} aria-label="Take profit and stop loss">
      <h3>TP / SL · {position.asset} {position.direction} {position.leverage}×</h3>
      <div className="sub">Entry {format(position.entry_price, 5)}. Leave a field empty to remove it.</div>
      <label className="field"><span className="muted">Take profit</span><span className="amount"><input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /></span></label>
      <label className="field"><span className="muted">Stop loss</span><span className="amount"><input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} /></span></label>
      <div className="warning" role="alert">{problem}</div>
      <div className="segments">
        <button className="seg" onClick={onCancel}>Cancel</button>
        <button className="seg active-sub" disabled={problem !== null} onClick={() => onSave(takeProfit, stopLoss)}>Save</button>
      </div>
    </dialog>
  );
}
