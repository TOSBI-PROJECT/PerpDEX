import { BASE_FEE, Contract, Keypair, nativeToScVal, Networks, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Action, Asset } from "./keeper.js";

export function createChain(server: rpc.Server, secret: string, tradingId: string, oracleId: string) {
    const keypair = Keypair.fromSecret(secret);

    async function build(contractId: string, method: string, ...args: xdr.ScVal[]) {
        const account = await server.getAccount(keypair.publicKey());
        return new TransactionBuilder(account, {fee: BASE_FEE, networkPassphrase: Networks.TESTNET}).addOperation(new Contract(contractId).call(method, ...args)).setTimeout(30).build();
    }

    async function read(contractId: string, method: string, ...args: xdr.ScVal[]) {
        const sim = await server.simulateTransaction(await build(contractId, method, ...args));
        if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
        return scValToNative(sim.result!.retval);
    }

    async function price(asset: Asset) {
        const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(asset)]);
        const data = await read(oracleId, 'lastprice', key);
        if (!data) throw new Error(`No price for ${asset}`);
        const decimals: number = await read(oracleId, 'decimals');
        return {price: data.price / 10n ** BigInt(decimals - 7), timestamp: Number(data.timestamp)};
    }

    // The contract has no view for side_cap, so read it from the instance storage.
    async function sideCap(): Promise<bigint> {
        const {val} = await server.getContractData(tradingId, xdr.ScVal.scvLedgerKeyContractInstance());
        if (val.type !== 'contractData' || val.contractData.val.type !== 'scvContractInstance') throw new Error('No contract instance');
        const config = val.contractData.val.instance.storage?.find((item) => scValToNative(item.key)[0] === 'Config');
        if (!config) throw new Error('No Config');
        return scValToNative(config.val).side_cap;
    }

    async function call(action: Action, id: string) {
        const arg = action === 'execute_limit'
            ? nativeToScVal(BigInt(id), { type: 'u64' })
            : xdr.ScVal.scvBytes(Buffer.from(id, 'hex'));
        const tx = await server.prepareTransaction(await build(tradingId, action, arg));
        tx.sign(keypair);
        const sent = await server.sendTransaction(tx);
        if (sent.status !== 'PENDING') throw new Error(`send ${sent.status}`);
        const done = await server.pollTransaction(sent.hash, { attempts: 30 });
        if (done.status !== 'SUCCESS') throw new Error(`${done.status} ${sent.hash}`);
        return sent.hash;
    }

    return {price, call, read, sideCap};
}