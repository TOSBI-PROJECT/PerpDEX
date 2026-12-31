import type { PendingOrder, Position } from '../lib/api';
import type { Tickers } from '../lib/binance';
import type { Protection } from '../lib/chain';
import { estimatePnl, liquidationPrice, openFee, usd, percentOf } from '../lib/money';

const priceDecimals = (asset: string) => (asset === 'XLM' ? 5 : 2);
const protection = (p: Protection) => {
  const minutes = Math.ceil((p.expiresAt - Date.now() / 1000) / 60);
  const left = minutes <= 0 ? 'settling…' : minutes < 60 ? `${minutes}m left` : minutes < 1440 ? `${Math.floor(minutes / 60)}h left` : `${Math.floor(minutes / 1440)}d left`;
  return <>{usd(p.maxPayout)}<div className="sub">{left}</div></>;
};
const signed = (value: bigint, collateral?: bigint) => (
  <span className={value < 0n ? 'red' : 'green'}>{value > 0n ? '+' : ''}{usd(value)}{collateral !== undefined && ` (${percentOf(value, collateral)})`}</span>
);
const txLink = (hash?: string | null) => (hash
  ? <a className="link" href={`https://stellar.expert/explorer/testnet/tx/${hash}`} target="_blank" rel="noreferrer">{hash.slice(0, 6)}…{hash.slice(-4)}</a>
  : '—');

// market on top with the leverage badge, direction below
export const side = (p: { asset: string; direction: Position['direction']; leverage?: number }) => (
  <div className={`side-cell is-${p.direction}`}>
    <strong>{p.asset}</strong>{p.leverage && <> <span className="lev">{p.leverage}×</span></>}
    <div className="dir">{p.direction === 'long' ? 'Long' : 'Short'}</div>
  </div>
);

export function OpenTable({ positions, protections, tickers, busy, onClose, onTpSl, onProtect }: {
  positions: Position[]; protections: Record<string, Protection>; tickers: Tickers; busy: boolean; onClose: (p: Position) => void; onTpSl: (p: Position) => void; onProtect: (p: Position) => void;
}) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['Asset - Direction', 'Protection', 'Size', 'Entry price', 'Mark price', 'Liquidation', 'PnL', 'Margin', 'TP / SL', 'Actions'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {positions.map((p) => {
            const price = tickers[p.asset]?.price;
            const entry = BigInt(p.entry_price);
            return (
              <tr key={p.id}>
                <td>{side(p)}</td>
                <td>{protections[p.id] ? protection(protections[p.id]!) : '—'}</td>
                <td>{usd(p.notional)} USDC</td>
                <td>{usd(entry, priceDecimals(p.asset))}</td>
                <td>{price === undefined ? '—' : usd(price, priceDecimals(p.asset))}</td>
                <td>{usd(liquidationPrice(entry, p.leverage, p.direction), priceDecimals(p.asset))}</td>
                <td>{price === undefined ? '—' : signed(estimatePnl(BigInt(p.notional), entry, price, p.direction), BigInt(p.collateral))}</td>
                <td>{usd(p.collateral)} USDC</td>
                <td>{p.take_profit ? usd(p.take_profit, priceDecimals(p.asset)) : '—'} / {p.stop_loss ? usd(p.stop_loss, priceDecimals(p.asset)) : '—'}</td>
                <td>
                  <button className="link" disabled={busy} onClick={() => onTpSl(p)}>TP/SL</button>
                  <button className="link" disabled={busy || p.id in protections} onClick={() => onProtect(p)}>Protect</button>
                  <button className="link" disabled={busy} onClick={() => onClose(p)}>Close</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const when = (value: string | number) => new Date(value).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });

export function ProtectionTable({ protections, positions, settleTxs }: { protections: Protection[]; positions: Position[]; settleTxs: Record<string, string> }) {
  const now = Date.now() / 1000;
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['ID', 'Asset - Direction', 'Status', 'Expires', 'Total cost', 'Max payout', 'Settlement price', 'Payout', 'TX'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {protections.map((p) => (
            <tr key={p.id}>
              <td>{p.id}</td>
              <td>{side({ ...p, leverage: positions.find((o) => o.id === p.positionId)?.leverage })}</td>
              <td>{p.settled ? 'Settled' : now < p.activeAt ? 'Pending' : now < p.expiresAt ? 'Active' : 'Settling…'}</td>
              <td>{when(p.expiresAt * 1000)}</td>
              <td>{usd(p.cost)} USDC</td>
              <td>{usd(p.maxPayout)} USDC</td>
              <td>{p.settled ? usd(p.settlePrice, priceDecimals(p.asset)) : '—'}</td>
              <td>{p.settled ? <span className={p.payout > 0n ? 'green' : undefined}>{usd(p.payout)} USDC</span> : '—'}</td>
              <td>{txLink(settleTxs[p.id])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OrderTable({ orders, busy, onCancel }: {
  orders: PendingOrder[]; busy: boolean; onCancel: (o: PendingOrder) => void;
}) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['Asset - Direction', 'Size', 'Limit price', 'Margin', 'Placed', 'Actions'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td>{side(o)}</td>
              <td>{usd(BigInt(o.collateral) * BigInt(o.leverage))} USDC</td>
              <td>{usd(o.limit_price, priceDecimals(o.asset))}</td>
              <td>{usd(o.collateral)} USDC</td>
              <td>{when(o.placed_at)}</td>
              <td><button className="link" disabled={busy} onClick={() => onCancel(o)}>Cancel</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function HistoryTable({ positions }: { positions: Position[] }) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['Asset - Direction', 'Size', 'Entry', 'Close', 'Reason', 'PnL after fees', 'Closed', 'TX'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {positions.map((p) => (
            <tr key={p.id}>
              <td>{side(p)}</td>
              <td>{usd(p.notional)} USDC</td>
              <td>{usd(p.entry_price, priceDecimals(p.asset))}</td>
              <td>{p.close_price === null ? '—' : usd(p.close_price, priceDecimals(p.asset))}</td>
              <td>{p.close_reason?.replace('_', ' ') ?? '—'}</td>
              <td>{p.payout === null ? '—' : signed(BigInt(p.payout) - BigInt(p.collateral) - openFee(BigInt(p.notional)))}</td>
              <td>{p.closed_at ? new Date(p.closed_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</td>
              <td>{txLink(p.close_tx_hash)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
