import { getAddress, getNetwork, isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import { Networks } from '@stellar/stellar-sdk';

// The Playwright test stands in for the extension. Only builds made for the test look for it.
type TestWallet = { address: () => Promise<string>; sign: (xdr: string) => Promise<string> };
const testWallet = (): TestWallet | undefined =>
  process.env.NEXT_PUBLIC_E2E === '1' ? (window as unknown as { testWallet?: TestWallet }).testWallet : undefined;

// Only the fact that the trader connected is kept; the wallet stays the source of the address.
const CONNECTED = 'wallet-connected';

export async function connect(): Promise<string> {
  const address = await askWallet();
  localStorage.setItem(CONNECTED, '1');
  return address;
}

export const disconnect = () => localStorage.removeItem(CONNECTED);

// After a reload: the address again, without any wallet prompt. Nothing if access or the network changed.
export async function reconnect(): Promise<string | undefined> {
  if (!localStorage.getItem(CONNECTED)) return;
  const test = testWallet();
  if (test) return test.address();
  const { address, error } = await getAddress();
  if (error || !address) return;
  if ((await getNetwork()).networkPassphrase === Networks.TESTNET) return address;
}

async function askWallet(): Promise<string> {
  const test = testWallet();
  if (test) return test.address();
  if (!(await isConnected()).isConnected) throw new Error('Freighter is not installed.');
  const access = await requestAccess();
  if (access.error) throw new Error(access.error.message);
  const network = await getNetwork();
  if (network.networkPassphrase !== Networks.TESTNET) throw new Error('Switch Freighter to Testnet.');
  return access.address;
}

export async function sign(xdr: string, address: string): Promise<string> {
  const test = testWallet();
  if (test) return test.sign(xdr);
  const signed = await signTransaction(xdr, { networkPassphrase: Networks.TESTNET, address });
  if (signed.error) throw new Error(signed.error.message);
  return signed.signedTxXdr;
}
