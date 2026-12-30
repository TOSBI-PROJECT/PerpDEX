'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Chart } from '../components/Chart';
import { HistoryTable, OpenTable, OrderTable } from '../components/tables';
import { TpSlDialog } from '../components/TpSlDialog';
import { TradeTicket, type Order } from '../components/TradeTicket';
import * as api from '../lib/api';
import { useTickers } from '../lib/binance';
import * as chain from '../lib/chain';
import { ASSETS, type Asset } from '../lib/config';
import { acceptablePrice, closeEstimate, contractError, estimatePnl, format } from '../lib/money';
import { connect } from '../lib/wallet';

const TABS = ['Trade', 'Portfolio', 'Vault'] as const;
const PERIODS = [['d7', '7d'], ['d30', '30d'], ['d90', '90d'], ['d180', '180d'], ['d365', '1y'], ['all', 'All']] as const;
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
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('Stellar testnet. No real money.');
  const [offline, setOffline] = useState(false);
  const tickers = useTickers();
  const current = useRef<string>(undefined);
  current.current = address;

  const fail = (error: unknown) => setNotice(contractError(error instanceof Error ? error.message : String(error)));

  const refresh = useCallback(async () => {
    const results = await Promise.allSettled([
      api.getMarkets().then(setMarkets),
      api.getVault().then(setVault),
      address ? chain.getAccount(address).then(setAccount) : Promise.resolve(),
    ]);
    setOffline(results.some((r) => r.status === 'rejected'));
  }, [address]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [refresh]);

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
      setPnl(undefined);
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
    setNotice('Sending 1,000 tUSDC…');
    await api.faucet(address!);
  }, '1,000 tUSDC received.');

  const WAIT = 'Sign in your wallet, then wait for the network…';

  function open(order: Order, summary: string) {
    if (!window.confirm(summary)) return;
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

  function close(p: api.Position) {
    const oracle = markets.find((m) => m.asset === p.asset);
    if (!oracle) return setNotice('No oracle price.');
    const price = BigInt(oracle.price);
    const receive = closeEstimate(BigInt(p.collateral), BigInt(p.notional), BigInt(p.entry_price), price, p.direction);
    if (!window.confirm(`Close ${p.direction} ${p.asset} ${p.leverage}x\nYou receive about ${format(receive)} tUSDC at the oracle price ${format(price, p.asset === 'XLM' ? 5 : 2)}`)) return;
    run(WAIT, () => chain.closePosition(address!, p.id, acceptablePrice(price, p.direction, 'close')), 'Position closed.');
  }

  async function loadMore() {
    try {
      const page = await api.getPositions(address!, { cursor: cursor! });
      merge(page.items);
      setCursor(page.next_cursor);
    } catch (error) {
      fail(error);
    }
  }

  const list = Object.values(positions);
  const opened = list.filter((p) => p.status === 'opened').sort((a, b) => b.opened_at.localeCompare(a.opened_at));
  const ended = list.filter((p) => p.status !== 'opened').sort((a, b) => (b.closed_at ?? '').localeCompare(a.closed_at ?? ''));
  const pending = Object.values(orders).filter((o) => o.status === 'pending').sort((a, b) => b.placed_at.localeCompare(a.placed_at));
  const market = markets.find((m) => m.asset === asset);
  const ticker = tickers[asset];
  const balance = account?.balance ?? null;
  const margin = opened.reduce((sum, p) => sum + BigInt(p.collateral), 0n);
  const unrealized = opened.reduce((sum, p) => {
    const price = tickers[p.asset]?.price;
    return price === undefined ? sum : sum + estimatePnl(BigInt(p.notional), BigInt(p.entry_price), price, p.direction);
  }, 0n);
  const money = (value: bigint | string | undefined | null) => (value === undefined || value === null ? '—' : format(value));
  const history = (
    <>
      {ended.length ? <HistoryTable positions={ended} /> : <div className="empty">{address ? 'No closed positions yet.' : 'Connect your wallet to see your history.'}</div>}
      {cursor && <button className="link" onClick={loadMore}>Load more</button>}
    </>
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
          <button className="get" disabled={busy || (balance !== null && balance >= FAUCET_AMOUNT)} title="1,000 tUSDC, only while you hold less than 1,000" onClick={getUsdc}>Get tUSDC</button>
        )}
        <button className="wallet" disabled={busy} onClick={connectWallet}>{address ? `${address.slice(0, 4)}…${address.slice(-4)}` : 'Connect wallet'}</button>
      </header>
      <div className="notice" role="status">{offline ? 'Cannot reach the API or the network. Numbers may be old.' : notice}</div>

      {tab === 'Trade' && (
        <main className="layout trade-page">
          <section className="panel market">
            <div>
              <select className="pair" aria-label="Market" value={asset} onChange={(e) => setAsset(e.target.value as Asset)}>
                {ASSETS.map((a) => <option key={a} value={a}>{a} / tUSDC</option>)}
              </select>
              <div className="label">Perpetual</div>
            </div>
            <div><div className="label">Market price</div><div className="value">{ticker ? format(ticker.price, asset === 'XLM' ? 5 : 2) : '—'}</div></div>
            <div><div className="label">24h change</div><div className={`value ${Number(ticker?.change) < 0 ? 'red' : 'green'}`}>{ticker ? `${Number(ticker.change).toFixed(2)}%` : '—'}</div></div>
            <div><div className="label">Oracle price</div><div className="value">{market ? format(market.price, asset === 'XLM' ? 5 : 2) : '—'}</div></div>
            <div><div className="label">24h volume</div><div className="value">{ticker ? `$${(ticker.volume / 1e6).toFixed(2)}M` : '—'}</div></div>
          </section>
          <Chart asset={asset} ticker={ticker} />
          <TradeTicket market={market} balance={balance} connected={!!address} busy={busy} onOpen={open} />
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
          <section className="panel account">
            <h3>Account overview</h3>
            <div className="kv"><span className="muted">Equity</span><strong>{balance === null ? '—' : format(balance + margin + unrealized)} tUSDC</strong></div>
            <div className="kv"><span className="muted">Available collateral</span><span>{money(balance)} tUSDC</span></div>
            <div className="kv"><span className="muted">Used margin</span><span>{address ? format(margin) : '—'} tUSDC</span></div>
            <div className="kv"><span className="muted">Unrealized PnL</span><span className={unrealized < 0n ? 'red' : 'green'}>{address ? format(unrealized) : '—'} tUSDC</span></div>
          </section>
        </main>
      )}

      {tab === 'Portfolio' && (
        <main className="layout">
          <section className="panel full">
            <div className="label">Realized PnL, after fees</div>
            <div className={`big ${pnl && BigInt(pnl[period]) < 0n ? 'red' : 'green'}`}>{money(pnl?.[period])} tUSDC</div>
            <div className="segments">
              {PERIODS.map(([key, name]) => <button key={key} className={`seg ${period === key ? 'active-sub' : ''}`} aria-pressed={period === key} onClick={() => setPeriod(key)}>{name}</button>)}
            </div>
          </section>
          <section className="panel full"><h3>Closed positions</h3>{history}</section>
        </main>
      )}

      {tab === 'Vault' && (
        <main className="layout">
          <section className="panel full">
            <div className="label">Vault capital</div>
            <div className="big">{money(vault?.capital)} tUSDC</div>
            <div className="meter" aria-hidden="true"><i style={{ width: `${vault && BigInt(vault.capital) > 0n ? Number((BigInt(vault.reserved) * 10_000n) / BigInt(vault.capital)) / 100 : 0}%` }} /></div>
            <div className="kv muted"><span>Reserved {money(vault?.reserved)}</span><span>Free {vault ? format(BigInt(vault.capital) - BigInt(vault.reserved)) : '—'}</span></div>
            <div className="sub">Refreshes every 5 s</div>
          </section>
          <section className="panel full">
            <h3>Open interest</h3>
            <div className="tablewrap">
              <table>
                <thead><tr><th>Market</th><th>Long</th><th>Short</th><th>Cap per side</th></tr></thead>
                <tbody>{markets.map((m) => <tr key={m.asset}><td>{m.asset}</td><td className="green">{format(m.long)}</td><td className="red">{format(m.short)}</td><td>{format(m.side_cap)}</td></tr>)}</tbody>
              </table>
            </div>
          </section>
        </main>
      )}
      {editing && <TpSlDialog position={editing} onSave={saveTpSl} onCancel={() => setEditing(undefined)} />}
      <footer className="foot">PerpDEX · Stellar testnet · Orders fill at the Reflector oracle price. Chart and mark price come from Binance and are for reference.</footer>
    </>
  );
}
