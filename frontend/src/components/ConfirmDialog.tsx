'use client';
import { useEffect, useRef, type ReactNode } from 'react';

export type CloseQuote = { rows: [name: string, value: ReactNode, tone?: 'green' | 'red'][] };

type Props = { quote: CloseQuote; onConfirm: () => void; onCancel: () => void };

// Closing has no summary on the page, so the trader reads the estimate here before signing.
export function ConfirmDialog({ quote, onConfirm, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} className="panel close-dialog" onClose={onCancel} aria-label="Close position">
      <div className="dialog-head">
        <h3>Close position</h3>
        <button aria-label="Dismiss" onClick={onCancel}>✕</button>
      </div>
      {quote.rows.map(([name, value, tone]) => <div key={name} className="kv"><span className="muted">{name}</span><strong className={tone}>{value}</strong></div>)}
      <div className="segments">
        <button className="seg" onClick={onCancel}>Cancel</button>
        <button className="seg short" onClick={onConfirm}>Close position</button>
      </div>
    </dialog>
  );
}
