import type { PendingOrder, Position } from '../lib/api';
import type { Tickers } from '../lib/binance';
import { estimatePnl, liquidationPrice, openFee, usd, usdShort, percentOf } from '../lib/money';

const priceDecimals = (asset: string) => (asset === 'XLM' ? 5 : 2);
const signed = (value: bigint, collateral?: bigint) => (
  <span className={value < 0n ? 'red' : 'green'}>{value > 0n ? '+' : ''}{usd(value)}{collateral !== undefined && ` (${percentOf(value, collateral)})`}</span>
);
const side = (p: Pick<Position, 'asset' | 'direction' | 'leverage'>) => (
  <>{p.asset}-PERP <span className={p.direction === 'long' ? 'green' : 'red'}>{p.direction === 'long' ? 'Long' : 'Short'} {p.leverage}×</span></>
);

export function OpenTable({ positions, tickers, busy, onClose, onTpSl }: {
  positions: Position[]; tickers: Tickers; busy: boolean; onClose: (p: Position) => void; onTpSl: (p: Position) => void;
}) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['Market / Side', 'Size', 'Entry', 'Mark price', 'Liquidation', 'PnL', 'Margin', 'TP / SL', 'Actions'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {positions.map((p) => {
            const price = tickers[p.asset]?.price;
            const entry = BigInt(p.entry_price);
            return (
              <tr key={p.id}>
                <td>{side(p)}</td>
                <td>{usdShort(p.notional)} USDC</td>
                <td>{usd(entry, priceDecimals(p.asset))}</td>
                <td>{price === undefined ? '—' : usd(price, priceDecimals(p.asset))}</td>
                <td>{usd(liquidationPrice(entry, p.leverage, p.direction), priceDecimals(p.asset))}</td>
                <td>{price === undefined ? '—' : signed(estimatePnl(BigInt(p.notional), entry, price, p.direction), BigInt(p.collateral))}</td>
                <td>{usdShort(p.collateral)} USDC</td>
                <td>{p.take_profit ? usd(p.take_profit, priceDecimals(p.asset)) : '—'} / {p.stop_loss ? usd(p.stop_loss, priceDecimals(p.asset)) : '—'}</td>
                <td>
                  <button className="link" disabled={busy} onClick={() => onTpSl(p)}>TP/SL</button>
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

export function OrderTable({ orders, busy, onCancel }: {
  orders: PendingOrder[]; busy: boolean; onCancel: (o: PendingOrder) => void;
}) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>{['Market / Side', 'Size', 'Limit price', 'Margin', 'Placed', 'Actions'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td>{side(o)}</td>
              <td>{usdShort(BigInt(o.collateral) * BigInt(o.leverage))} USDC</td>
              <td>{usd(o.limit_price, priceDecimals(o.asset))}</td>
              <td>{usdShort(o.collateral)} USDC</td>
              <td>{new Date(o.placed_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}</td>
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
        <thead><tr>{['Market / Side', 'Size', 'Entry', 'Close', 'Reason', 'PnL after fees', 'Closed'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {positions.map((p) => (
            <tr key={p.id}>
              <td>{side(p)}</td>
              <td>{usdShort(p.notional)} USDC</td>
              <td>{usd(p.entry_price, priceDecimals(p.asset))}</td>
              <td>{p.close_price === null ? '—' : usd(p.close_price, priceDecimals(p.asset))}</td>
              <td>{p.close_reason?.replace('_', ' ') ?? '—'}</td>
              <td>{p.payout === null ? '—' : signed(BigInt(p.payout) - BigInt(p.collateral) - openFee(BigInt(p.notional)))}</td>
              <td>{p.closed_at ? new Date(p.closed_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
