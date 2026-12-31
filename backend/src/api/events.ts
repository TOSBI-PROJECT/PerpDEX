import { StrKey } from '@stellar/stellar-sdk';
import type { Server } from 'node:http';
import pg from 'pg';
import WebSocket, { WebSocketServer } from 'ws';
import { POSITION_COLUMNS } from './api.service.js';

export async function startEvents(server: Server, db: pg.Pool, listenConfig: pg.ClientConfig) {
    const wss = new WebSocketServer({server, path: '/ws'});
    const channels = new Map<string, Set<WebSocket>>();
    wss.on('connection', (socket, request) => {
        socket.on('error', console.error);
        const trader = new URL(request.url!, 'http://api').searchParams.get('trader');
        if (!trader || !StrKey.isValidEd25519PublicKey(trader)) {
            socket.close(1008, 'invalid trader');
            return;
        }
        if (!listener) {
            socket.close(1013, 'try again later');
            return;
        }
        const sockets = channels.get(trader) ?? new Set<WebSocket>();
        sockets.add(socket);
        channels.set(trader, sockets);
        socket.on('close', () => {
            sockets.delete(socket);
            if (sockets.size === 0) channels.delete(trader);
        });
    });

    async function send(channel: string, id: string) {
        // the same columns as REST, or an update would wipe the ones only REST has
        const columns = channel === 'positions' ? POSITION_COLUMNS : '*';
        const {rows} = await db.query(`SELECT ${columns} FROM ${channel} WHERE id = $1`, [id]);
        const data = rows[0];
        if (!data) return;
        const message = JSON.stringify({type: channel === 'positions' ? 'position' : 'order', data});
        for (const socket of channels.get(data.trader) ?? []) socket.send(message);
    }

    let listener: pg.Client | undefined;
    let stopped = false;
    async function listen() {
        const client = new pg.Client(listenConfig);
        client.on('error', console.error);
        client.on('notification', ({channel, payload}) => {
            send(channel, payload!).catch(console.error);
        });
        client.on('end', () => {
            if (listener !== client) return;
            listener = undefined;
            for (const socket of wss.clients) socket.terminate();
            retry();
        });
        await client.connect();
        await client.query('LISTEN positions; LISTEN orders');
        if (stopped) return client.end();
        listener = client;
    }

    function retry() {
        setTimeout(() => {
            if (stopped) return;
            listen().catch((error) => {
                console.error(error);
                retry();
            });
        }, 1_000);
    }

    async function stop() {
        stopped = true;
        for (const socket of wss.clients) socket.terminate();
        wss.close();
        const client = listener;
        listener = undefined;
        await client?.end();
    }

    await listen();
    return {stop};
}