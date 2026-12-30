import { getNetwork, isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import { Networks } from '@stellar/stellar-sdk';

// The Playwright test stands in for the extension. Only builds made for the test look for it.
type TestWallet = { address: () => Promise<string>; sign: (xdr: string) => Promise<string> };
const testWallet = (): TestWallet | undefined =>
  process.env.NEXT_PUBLIC_E2E === '1' ? (window as unknown as { testWallet?: TestWallet }).testWallet : undefined;

export async function connect(): Promise<string> {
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
