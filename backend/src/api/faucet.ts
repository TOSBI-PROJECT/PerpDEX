import { Asset, BASE_FEE, Keypair, Networks, Operation, rpc, TransactionBuilder, xdr } from '@stellar/stellar-sdk';

// The faucet account is also the tUSDC issuer.
export function createFaucet(server: rpc.Server, secret: string) {
    const keypair = Keypair.fromSecret(secret);
    const tusdc = new Asset('tUSDC', keypair.publicKey());

    // Not server.getTrustline: it reports an RPC failure as "no trustline".
    async function usdcBalance(address: string): Promise<bigint | null> {
        const key = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
            accountId: Keypair.fromPublicKey(address).xdrAccountId(),
            asset: tusdc.toTrustLineXdrObject(),
        }));
        const {entries} = await server.getLedgerEntries(key);
        const val = entries[0]?.val;
        return val?.type === 'trustline' ? BigInt(val.value.balance) : null;
    }

    async function sendUsdc(address: string, amount: bigint) {
        const decimal = `${amount / 10_000_000n}.${String(amount % 10_000_000n).padStart(7, '0')}`;
        const account = await server.getAccount(keypair.publicKey());
        const tx = new TransactionBuilder(account, {fee: BASE_FEE, networkPassphrase: Networks.TESTNET})
            .addOperation(Operation.payment({destination: address, asset: tusdc, amount: decimal}))
            .setTimeout(30)
            .build();
        tx.sign(keypair);
        const sent = await server.sendTransaction(tx);
        if (sent.status !== 'PENDING') throw new Error(`send ${sent.status}`);
        const done = await server.pollTransaction(sent.hash, {attempts: 30});
        if (done.status !== 'SUCCESS') throw new Error(`${done.status} ${sent.hash}`);
        return sent.hash;
    }

    return {usdcBalance, sendUsdc};
}
