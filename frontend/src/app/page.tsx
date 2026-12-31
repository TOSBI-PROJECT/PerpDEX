'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Chart } from '../components/Chart';
import { ConfirmDialog, type CloseQuote } from '../components/ConfirmDialog';
import { Portfolio } from '../components/Portfolio';
import { HistoryTable, OpenTable, OrderTable } from '../components/tables';
import { TpSlDialog } from '../components/TpSlDialog';
import { TradeTicket, type Order } from '../components/TradeTicket';
import * as api from '../lib/api';
import { useTickers } from '../lib/binance';
import * as chain from '../lib/chain';
import { ASSETS, type Asset } from '../lib/config';
import { acceptablePrice, closeEstimate, contractError, estimatePnl, usd, usdShort, percentOf } from '../lib/money';
import { connect, disconnect, reconnect } from '../lib/wallet';

const TABS = ['Trade', 'Portfolio', 'Vault'] as const;
const FAUCET_AMOUNT = 1_000n * 10_000_000n;

export default function Page() {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Trade');
  const [bottom, setBottom] = useState<'positions' | 'orders' | 'history'>('positions');
  const [asset, setAsset] = useState<Asset>('XLM');
  const [address, setAddress] = useState<string>();
  const [account, setAccount] = useState<chain.Account>();
  const [markets, setMarkets] = useState<api.Market[]>([]);
  const [vault, setVault] = useState<api.Vault>();
  const [pnl, setPnl] = useState<api.Pnl>();
  const [period, setPeriod] = useState<keyof api.Pnl>('d30');
  const [positions, setPositions] = useState<Record<string, api.Position>>({});
  const [orders, setOrders] = useState<Record<string, api.PendingOrder>>({});
  const [editing, setEditing] = useState<api.Position>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [closing, setClosing] = useState<api.Position>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [offline, setOffline] = useState(false);
  const tickers = useTickers();
  const current = useRef<string>(undefined);
  current.current = address;

  const fail = (error: unknown) => setNotice(contractError(error instanceof Error ? error.message : String(error)));

  const refresh = useCallback(async () => {
    const results = await Promise.allSettled([
      api.getMarkets().then(setMarkets),
      api.getVault().then(setVault),
      // a late answer must not bring back the account of a disconnected wallet
      address ? chain.getAccount(address).then((a) => { if (current.current === address) setAccount(a); }) : Promise.resolve(),
    ]);
    setOffline(results.some((r) => r.status === 'rejected'));
  }, [address]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    reconnect().then((found) => { if (found) setAddress(found); }).catch(fail);
  }, []);

  const merge = (items: api.Position[]) => setPositions((all) => ({ ...all, ...Object.fromEntries(items.map((p) => [p.id, p])) }));

  const mergeOrders = (items: api.PendingOrder[]) => setOrders((all) => ({ ...all, ...Object.fromEntries(items.map((o) => [o.id, o])) }));

  // Every open position must be listed, so follow all their pages; history comes a page at a time.
  const load = useCallback(async (trader: string) => {
    const open: api.Position[] = [];
    let next: string | undefined;
    do {
      const page = await api.getPositions(trader, { status: 'opened', ...(next && { cursor: next }) });
      open.push(...page.items);
      next = page.next_cursor ?? undefined;
    } while (next);
    const pending: api.PendingOrder[] = [];
    let after: string | undefined;
    do {
      const page = await api.getPendingOrders(trader, after);
      pending.push(...page.items);
      after = page.next_cursor ?? undefined;
    } while (after);
    const [latest, totals] = await Promise.all([api.getPositions(trader), api.getPnl(trader)]);
    if (current.current !== trader) return;
    merge([...open, ...latest.items]);
    mergeOrders(pending);
    setCursor(latest.next_cursor);
    setPnl(totals);
  }, []);

  // Subscribe first, then reload, so nothing falls between the two.
  useEffect(() => {
    if (!address) return;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let stopped = false;
    const open = () => {
      socket = new WebSocket(api.eventsUrl(address));
      socket.onopen = () => { load(address).catch(fail); };
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'order') return mergeOrders([message.data]);
        merge([message.data]);
        if (message.data.status !== 'opened') api.getPnl(address).then(setPnl).catch(fail);
      };
      socket.onclose = () => { if (!stopped) retry = setTimeout(open, 2_000); };
    };
    load(address).catch(fail);
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.close();
      setPositions({});
      setOrders({});
      setEditing(undefined);
      setClosing(undefined);
      setPnl(undefined);
      setCursor(null);
    };
  }, [address, load]);

  async function run(label: string, work: () => Promise<unknown>, done: string) {
    setBusy(true);
    setNotice(label);
    try {
      await work();
      setNotice(done);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  const connectWallet = () => run('Connecting wallet…', async () => setAddress(await connect()), 'Wallet connected.');

  const getUsdc = () => run('Check your wallet…', async () => {
    if (account!.balance === null) await chain.addTrustline(address!);
    setNotice('Sending $1,000 USDC…');
    await api.faucet(address!);
  }, '$1,000 USDC received.');

  function disconnectWallet() {
    disconnect();
    setAddress(undefined);
    setAccount(undefined);
    setNotice('Wallet disconnected.');
  }

  const WAIT = 'Sign in your wallet, then wait for the network…';

  function open(order: Order) {
    const { direction, collateral, leverage, price, takeProfit, stopLoss } = order;
    const base = { asset, direction, collateral, leverage };
    if (order.type === 'limit') {
      run(WAIT, () => chain.placeLimit(address!, { ...base, limitPrice: price }), 'Limit order placed.');
      return;
    }
    run(WAIT, async () => {
      const id = await chain.openPosition(address!, { ...base, acceptablePrice: price });
      if (takeProfit === null && stopLoss === null) return;
      setNotice('Position opened. Sign once more to set TP / SL…');
      // the position exists now, so say so if only this second step fails
      await chain.setTpSl(address!, id, takeProfit, stopLoss).catch((error: Error) => {
        throw new Error(`Position opened, but TP / SL was not set. ${contractError(error.message)}`);
      });
    }, 'Position opened.');
  }

  function saveTpSl(takeProfit: bigint | null, stopLoss: bigint | null) {
    const { id } = editing!;
    setEditing(undefined);
    run(WAIT, () => chain.setTpSl(address!, id, takeProfit, stopLoss), 'TP / SL saved.');
  }

  function cancel(order: api.PendingOrder) {
    run(WAIT, () => chain.cancelLimit(address!, order.id), 'Order cancelled. Collateral and fee are back.');
  }

  const oraclePrice = (of: Asset) => {
    const found = markets.find((m) => m.asset === of);
    return found && BigInt(found.price);
  };

  const close = (p: api.Position) => (oraclePrice(p.asset) === undefined ? setNotice('No oracle price.') : setClosing(p));

  // Both numbers follow the chart price, as in the table. The contract pays at the oracle price, so the payout differs a little.
  function closeQuote(p: api.Position): CloseQuote {
    const [notional, entry] = [BigInt(p.notional), BigInt(p.entry_price)];
    const mark = tickers[p.asset]?.price;
    let unrealized: CloseQuote['rows'][number] = ['PnL', '—'];
    if (mark !== undefined) {
      const value = estimatePnl(notional, entry, mark, p.direction);
      const sign = value > 0n ? '+' : '';
      unrealized = ['PnL', `${sign}${usd(value)} USDC (${percentOf(value, BigInt(p.collateral))})`, value < 0n ? 'red' : 'green'];
    }
    return {
      rows: [
        ['Position', `${p.asset} ${p.direction === 'long' ? 'Long' : 'Short'} ${p.leverage}×`],
        ['Size', `${usdShort(notional)} USDC`],
        unrealized,
        ['You receive (est.)', mark === undefined ? '—' : `${usd(closeEstimate(BigInt(p.collateral), notional, entry, mark, p.direction))} USDC`],
      ],
    };
  }

  function sendClose(p: api.Position) {
    setClosing(undefined);
    const price = oraclePrice(p.asset);
    if (price === undefined) return setNotice('No oracle price.');
    run(WAIT, () => chain.closePosition(address!, p.id, acceptablePrice(price, p.direction, 'close')), 'Position closed.');
  }

  async function loadMore() {
    const trader = address!;
    try {
      const page = await api.getPositions(trader, { cursor: cursor! });
      if (current.current !== trader) return;
      merge(page.items);
      setCursor(page.next_cursor);
    } catch (error) {
      fail(error);
    }
  }

  // shortcut: the portfolio's chart and stats need the whole history, so follow every page; add a stats endpoint when it grows long
  useEffect(() => {
    if (tab === 'Portfolio' && cursor) loadMore();
  }, [tab, cursor]);

  const list = Object.values(positions);
  const opened = list.filter((p) => p.status === 'opened').sort((a, b) => b.opened_at.localeCompare(a.opened_at));
  const ended = list.filter((p) => p.status !== 'opened').sort((a, b) => (b.closed_at ?? '').localeCompare(a.closed_at ?? ''));
  const pending = Object.values(orders).filter((o) => o.status === 'pending').sort((a, b) => b.placed_at.localeCompare(a.placed_at));
  const market = markets.find((m) => m.asset === asset);
  const ticker = tickers[asset];
  const balance = account?.balance ?? null;
  const money = (value: bigint | string | undefined | null) => (value === undefined || value === null ? '—' : usd(value));
  const history = (
    <>
      {ended.length ? <HistoryTable positions={ended} /> : <div className="empty">{address ? 'No closed positions yet.' : 'Connect your wallet to see your history.'}</div>}
      {cursor && <button className="link" onClick={loadMore}>Load more</button>}
    </>
  );

  const activity = (
    <section className="panel positions">
      <div className="bar">
        <button className="tf" aria-pressed={bottom === 'positions'} onClick={() => setBottom('positions')}>Positions ({opened.length})</button>
        <button className="tf" aria-pressed={bottom === 'orders'} onClick={() => setBottom('orders')}>Open orders ({pending.length})</button>
        <button className="tf" aria-pressed={bottom === 'history'} onClick={() => setBottom('history')}>Trade history</button>
      </div>
      {bottom === 'history' ? history
        : bottom === 'orders' ? (pending.length ? <OrderTable orders={pending} busy={busy} onCancel={cancel} /> : <div className="empty">{address ? 'No pending orders.' : 'Connect your wallet to see your orders.'}</div>)
        : opened.length ? <OpenTable positions={opened} tickers={tickers} busy={busy} onClose={close} onTpSl={setEditing} />
        : <div className="empty">{address ? 'No open positions.' : 'Connect your wallet to see your positions.'}</div>}
    </section>
  );

  return (
    <>
      <header>
        <div className="logo">Perp<b>DEX</b></div>
        <nav aria-label="Pages">
          {TABS.map((name) => <button key={name} aria-current={tab === name ? 'page' : undefined} onClick={() => setTab(name)}>{name}</button>)}
        </nav>
        <div className="spacer" />
        <span className="tag hide-sm">Stellar Testnet</span>
        {address && account && !account.funded && (
          <button className="get" disabled={busy} onClick={() => run('Asking friendbot for test XLM…', () => chain.fundWithFriendbot(address), 'Account funded with test XLM.')}>Get test XLM</button>
        )}
        {address && account?.funded && (
          <button className="get" disabled={busy || (balance !== null && balance >= FAUCET_AMOUNT)} title="$1,000 USDC, only while you hold less than $1,000" onClick={getUsdc}>Get USDC</button>
        )}
        <button className="wallet" disabled={busy} onClick={connectWallet}>{address ? `${address.slice(0, 4)}…${address.slice(-4)}` : 'Connect wallet'}</button>
        {address && <button className="get" disabled={busy} aria-label="Disconnect" title="Disconnect wallet" onClick={disconnectWallet}>✕</button>}
      </header>
      <div className="notice" role="status">{offline ? 'Cannot reach the API or the network. Numbers may be old.' : notice}</div>

      {tab === 'Trade' && (
        <main className="layout trade-page">
          <section className="panel market">
            <div>
              <select className="pair" aria-label="Market" value={asset} onChange={(e) => setAsset(e.target.value as Asset)}>
                {ASSETS.map((a) => <option key={a} value={a}>{a} / USDC</option>)}
              </select>
              <div className="label">Perpetual</div>
            </div>
            <div><div className="label">Market price</div><div className="value">{ticker ? usd(ticker.price, asset === 'XLM' ? 5 : 2) : '—'}</div></div>
            <div><div className="label">24h change</div><div className={`value ${Number(ticker?.change) < 0 ? 'red' : 'green'}`}>{ticker ? `${Number(ticker.change).toFixed(2)}%` : '—'}</div></div>
            <div><div className="label">Oracle price</div><div className="value">{market ? usd(market.price, asset === 'XLM' ? 5 : 2) : '—'}</div></div>
            <div><div className="label">24h volume</div><div className="value">{ticker ? `$${(ticker.volume / 1e6).toFixed(2)}M` : '—'}</div></div>
          </section>
          <Chart asset={asset} ticker={ticker} />
          <TradeTicket market={market} live={ticker?.price} balance={balance} connected={!!address} busy={busy} onOpen={open} />
          {activity}
        </main>
      )}

      {tab === 'Portfolio' && (
        <Portfolio balance={balance} open={opened} pending={pending} closed={ended} tickers={tickers} pnl={pnl} period={period} onPeriod={setPeriod}>
          {activity}
        </Portfolio>
      )}

      {tab === 'Vault' && (
        <main className="layout">
          <section className="panel full">
            <div className="label">Vault capital</div>
            <div className="big">{money(vault?.capital)} USDC</div>
            <div className="meter" aria-hidden="true"><i style={{ width: `${vault && BigInt(vault.capital) > 0n ? Number((BigInt(vault.reserved) * 10_000n) / BigInt(vault.capital)) / 100 : 0}%` }} /></div>
            <div className="kv muted"><span>Reserved {money(vault?.reserved)}</span><span>Free {vault ? usd(BigInt(vault.capital) - BigInt(vault.reserved)) : '—'}</span></div>
          </section>
          <section className="panel full">
            <h3>Total open positions</h3>
            <div className="tablewrap">
              <table>
                <thead><tr><th>Market</th><th>Long</th><th>Short</th><th>Max per side</th></tr></thead>
                <tbody>{markets.map((m) => <tr key={m.asset}><td>{m.asset}</td><td className="green">{usd(m.long)}</td><td className="red">{usd(m.short)}</td><td>{usd(m.side_cap)}</td></tr>)}</tbody>
              </table>
            </div>
          </section>
        </main>
      )}
      {closing && <ConfirmDialog quote={closeQuote(closing)} onConfirm={() => sendClose(closing)} onCancel={() => setClosing(undefined)} />}
      {editing && <TpSlDialog position={editing} price={tickers[editing.asset]?.price} onSave={saveTpSl} onCancel={() => setEditing(undefined)} />}
    </>
  );
}
