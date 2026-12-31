import {
  Address, Asset, BASE_FEE, Contract, Keypair, nativeToScVal, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';
import { RPC_URL, TOSBI_VAULT_ID, TRADING_ID, TUSDC_ISSUER } from './config';
import type { Direction } from './money';
import { sign } from './wallet';

const server = new rpc.Server(RPC_URL);
const tusdc = new Asset('tUSDC', TUSDC_ISSUER);

export type Account = { funded: boolean; balance: bigint | null }; // balance null: no trustline

export async function getAccount(address: string): Promise<Account> {
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  const { entries } = await server.getLedgerEntries(
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: tusdc.toTrustLineXdrObject() })),
  );
  let funded = false;
  let balance: bigint | null = null;
  for (const { val } of entries) {
    if (val.type === 'account') funded = true;
    if (val.type === 'trustline') balance = BigInt(val.value.balance);
  }
  return { funded, balance };
}

export type Protection = {
  id: string; positionId: string; asset: string; direction: Direction; settled: boolean;
  cost: bigint; maxPayout: bigint; payout: bigint; settlePrice: bigint;
  activeAt: number; expiresAt: number; // seconds
};

// Every protection this wallet bought for this exchange, newest first, read straight from tosbi's vault.
// shortcut: walks every record the vault has; index them once there are thousands.
export async function getProtections(trader: string): Promise<Protection[]> {
  const contract = new Address(TOSBI_VAULT_ID).toScAddress();
  const found: Protection[] = [];
  for (let from = 0; ; from += 200) { // 200 keys is the most one call takes
    const { entries } = await server.getLedgerEntries(...Array.from({ length: 200 }, (_, i) => {
      const key = xdr.ScVal.scvVec([nativeToScVal('Protection', { type: 'symbol' }), nativeToScVal(BigInt(from + i), { type: 'u64' })]);
      return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability: xdr.ContractDataDurability.persistent }));
    }));
    if (!entries.length) return found.sort((a, b) => Number(b.id) - Number(a.id));
    for (const { val } of entries) {
      if (val.type !== 'contractData') continue;
      const p = scValToNative(val.value.val);
      if (p.trader !== trader || p.perpdex !== TRADING_ID) continue;
      found.push({
        id: String(p.id), positionId: String(p.position_id), asset: p.asset, direction: p.direction === 0 ? 'long' : 'short',
        settled: p.status === 1, cost: p.premium + p.fee, maxPayout: p.max_payout, payout: p.payout, settlePrice: p.settle_price,
        activeAt: Number(p.t_active), expiresAt: Number(p.t_expire),
      });
    }
  }
}

// Testnet only: creates the account with test XLM for fees.
export async function fundWithFriendbot(address: string) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${address}`);
  if (!res.ok) throw new Error('Friendbot could not fund this account.');
}

// `unsigned` is a transaction in XDR, built here or by tosbi's pricer.
export async function signAndSend(address: string, unsigned: string) {
  const signed = TransactionBuilder.fromXDR(await sign(unsigned, address), Networks.TESTNET);
  const sent = await server.sendTransaction(signed);
  if (sent.status !== 'PENDING') throw new Error(`The network refused the transaction (${sent.status}).`);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== 'SUCCESS') throw new Error(`Transaction ${done.status}: ${sent.hash}`);
  return done.returnValue;
}

async function submit(address: string, operation: xdr.Operation, isContractCall: boolean) {
  const account = await server.getAccount(address);
  let tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(180) // the trader needs time to read the wallet prompt
    .build();
  // Simulates the call, so a contract error shows up before the wallet asks for a signature.
  if (isContractCall) tx = await server.prepareTransaction(tx);
  return signAndSend(address, tx.toXDR());
}

export const addTrustline = (address: string) => submit(address, Operation.changeTrust({ asset: tusdc }), false);

const trading = new Contract(TRADING_ID);
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });

export async function openPosition(
  address: string,
  order: { asset: string; direction: Direction; collateral: bigint; leverage: number; acceptablePrice: bigint },
) {
  const result = await submit(address, trading.call(
    'open_position',
    nativeToScVal(address, { type: 'address' }),
    xdr.ScVal.scvSymbol(order.asset),
    xdr.ScVal.scvU32(order.direction === 'long' ? 0 : 1),
    i128(order.collateral),
    xdr.ScVal.scvU32(order.leverage),
    i128(order.acceptablePrice),
  ), true);
  return String(scValToNative(result!)); // the new position id, a u64
}

const optional = (value: bigint | null) => (value === null ? xdr.ScVal.scvVoid() : i128(value));
const u64 = (id: string) => nativeToScVal(BigInt(id), { type: 'u64' });

export const setTpSl = (address: string, id: string, takeProfit: bigint | null, stopLoss: bigint | null) =>
  submit(address, trading.call('set_tp_sl', u64(id), optional(takeProfit), optional(stopLoss)), true);

export const placeLimit = (
  address: string,
  order: { asset: string; direction: Direction; collateral: bigint; leverage: number; limitPrice: bigint },
) =>
  submit(address, trading.call(
    'limit_order',
    nativeToScVal(address, { type: 'address' }),
    xdr.ScVal.scvSymbol(order.asset),
    xdr.ScVal.scvU32(order.direction === 'long' ? 0 : 1),
    i128(order.collateral),
    xdr.ScVal.scvU32(order.leverage),
    i128(order.limitPrice),
  ), true);

export const cancelLimit = (address: string, id: string) =>
  submit(address, trading.call('cancel_limit', u64(id)), true);

export function closePosition(address: string, id: string, acceptablePrice: bigint) {
  return submit(address, trading.call('close_position', u64(id), i128(acceptablePrice)), true);
}
