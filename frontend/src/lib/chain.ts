import {
  Asset, BASE_FEE, Contract, Keypair, nativeToScVal, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';
import { RPC_URL, TRADING_ID, TUSDC_ISSUER } from './config';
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

// Testnet only: creates the account with test XLM for fees.
export async function fundWithFriendbot(address: string) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${address}`);
  if (!res.ok) throw new Error('Friendbot could not fund this account.');
}

async function submit(address: string, operation: xdr.Operation, isContractCall: boolean) {
  const account = await server.getAccount(address);
  let tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(180) // the trader needs time to read the wallet prompt
    .build();
  // Simulates the call, so a contract error shows up before the wallet asks for a signature.
  if (isContractCall) tx = await server.prepareTransaction(tx);
  const signed = TransactionBuilder.fromXDR(await sign(tx.toXDR(), address), Networks.TESTNET);
  const sent = await server.sendTransaction(signed);
  if (sent.status !== 'PENDING') throw new Error(`The network refused the transaction (${sent.status}).`);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== 'SUCCESS') throw new Error(`Transaction ${done.status}: ${sent.hash}`);
  return done.returnValue;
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
  return Buffer.from(scValToNative(result!)).toString('hex'); // the new position id
}

const optional = (value: bigint | null) => (value === null ? xdr.ScVal.scvVoid() : i128(value));
const bytes = (id: string) => xdr.ScVal.scvBytes(Buffer.from(id, 'hex'));

export const setTpSl = (address: string, id: string, takeProfit: bigint | null, stopLoss: bigint | null) =>
  submit(address, trading.call('set_tp_sl', bytes(id), optional(takeProfit), optional(stopLoss)), true);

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
  submit(address, trading.call('cancel_limit', nativeToScVal(BigInt(id), { type: 'u64' })), true);

export function closePosition(address: string, id: string, acceptablePrice: bigint) {
  return submit(address, trading.call('close_position', xdr.ScVal.scvBytes(Buffer.from(id, 'hex')), i128(acceptablePrice)), true);
}
