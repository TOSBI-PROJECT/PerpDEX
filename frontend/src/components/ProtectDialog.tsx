'use client';
import { useEffect, useRef, useState } from 'react';
import { getQuote, type Position, type Quote } from '../lib/api';
import { side } from './tables';
import { toUnits, usd } from '../lib/money';

type Props = { position: Position; price?: bigint; onBuy: (unsigned: string) => void; onCancel: () => void };

// The durations tosbi's pricer has volatility tables for, in seconds.
const DURATIONS: [number, string][] = [
  [900, '15m'], [3600, '1h'], [14400, '4h'], [43200, '12h'], [86400, '1d'], [259200, '3d'], [604800, '7d'],
];

const REFUSALS: Record<string, string> = {
  WalletCapExceeded: 'The payout is above the limit for one wallet. Insure less or lower the price move.',
  AlreadyCovered: 'This position is already protected.',
  PositionTooNew: 'This position is too new. Try again in a minute.',
};

export function ProtectDialog({ position, price, onBuy, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [amount, setAmount] = useState('20');
  const [duration, setDuration] = useState(86400);
  const [percent, setPercent] = useState('25');
  const [quote, setQuote] = useState<Quote>();
  const [problem, setProblem] = useState('');
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const request = useRef(0);
  useEffect(() => { dialog.current?.showModal(); }, []);
  // a quote lives 30 seconds
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 1_000);
    return () => clearInterval(timer);
  }, []);

  const units = toUnits(amount);
  const drop = Number(percent);
  // what the position is worth now; the pricer has the last word
  const worth = price === undefined ? undefined : (BigInt(position.notional) * price) / BigInt(position.entry_price);
  const invalid = units === null || units < 20n * 10_000_000n ? 'Enter at least 20 USDC.'
    : worth !== undefined && units > worth ? `This position is worth ${usd(worth)} USDC, the most you can insure.`
    : !(drop >= 5 && drop <= 50) ? 'The price move must be 5% to 50%.' : '';

  // an old price must not stay on screen next to new inputs, even if its answer is still on the way
  function edit(change: () => void) {
    change();
    request.current++;
    setQuote(undefined);
    setProblem('');
    setLoading(false);
  }

  async function ask() {
    const mine = ++request.current;
    setLoading(true);
    setProblem('');
    try {
      const answer = await getQuote({ trader: position.trader, positionId: position.id, amount: amount.trim(), duration, rangeBps: Math.round(drop * 100) });
      if (mine !== request.current) return;
      setNow(Date.now() / 1000);
      setQuote(answer);
      if (answer.rejected) setProblem(REFUSALS[answer.rejected.name] ?? `The contract refuses this: ${answer.rejected.name}.`);
    } catch (error) {
      if (mine === request.current) setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }

  const left = quote ? Math.max(0, Math.floor(Number(quote.quote.expires_at) - now)) : 0;
  const tx = left > 0 ? quote?.tx : undefined;
  // a quote the contract accepts is shown for confirmation; anything else stays on the form
  const offer = quote && !quote.rejected ? quote.quote : undefined;
  const decimals = position.asset === 'XLM' ? 5 : 2;
  const fall = position.direction === 'long' ? 'falls' : 'rises';

  return (
    <dialog ref={dialog} className="panel close-dialog" onClose={onCancel} aria-label="Protect position">
      <div className="dialog-head">
        <h3>{offer ? 'Confirm protection' : 'Protect position'}</h3>
        <button aria-label="Dismiss" onClick={onCancel}>✕</button>
      </div>
      <div className="kv"><span className="muted">Position</span>{side(position)}</div>
      <div className="kv"><span className="muted">Size</span><strong>{usd(position.notional)} USDC</strong></div>
      {offer ? (
        <>
          <div className="kv"><span className="muted">Cover</span><strong>{amount.trim()} USDC for {DURATIONS.find(([seconds]) => seconds === duration)![1]}</strong></div>
          <div className="kv"><span className="muted">Premium</span><strong>{usd(offer.premium)} USDC</strong></div>
          <div className="kv"><span className="muted">Protection fee</span><strong>{usd(offer.fee)} USDC</strong></div>
          <div className="kv"><span className="muted">Total cost</span><strong>{usd(BigInt(offer.premium) + BigInt(offer.fee))} USDC</strong></div>
          <div className="kv"><span className="muted">Max payout</span><strong className="green">{usd(offer.max_payout)} USDC</strong></div>
          <div className="kv"><span className="muted">Start price</span><strong>{usd(offer.p_start, decimals)}</strong></div>
          <div className="kv"><span className="muted">Max payout price</span><strong>{usd(offer.p_end, decimals)}</strong></div>
          <div className="kv sub"><span>Quote</span><span>{left > 0 ? `valid for ${left}s` : 'expired'}</span></div>
        </>
      ) : (
        <>
          <label className="field"><span className="muted">Cover</span><span className="amount"><input inputMode="decimal" value={amount} onChange={(e) => edit(() => setAmount(e.target.value))} /> USDC</span></label>
          <label className="field"><span className="muted">Full payout if price {fall}</span><span className="amount"><input inputMode="decimal" value={percent} onChange={(e) => edit(() => setPercent(e.target.value))} /> %</span></label>
          <div className="muted">Duration</div>
          <div className="segments" role="group" aria-label="Duration">
            {DURATIONS.map(([seconds, label]) => (
              <button key={seconds} className={`seg${duration === seconds ? ' active-sub' : ''}`} aria-pressed={duration === seconds} onClick={() => edit(() => setDuration(seconds))}>{label}</button>
            ))}
          </div>
        </>
      )}
      <div className="warning" role="alert">{invalid || problem}</div>
      <div className="segments">
        <button className="seg" onClick={offer ? () => edit(() => {}) : onCancel}>{offer ? 'Back' : 'Cancel'}</button>
        {tx
          ? <button className="seg active-sub" onClick={() => onBuy(tx)}>Confirm</button>
          : <button className="seg active-sub" disabled={loading || invalid !== ''} onClick={ask}>{loading ? 'Getting quote…' : offer ? 'New quote' : 'Buy'}</button>}
      </div>
    </dialog>
  );
}
