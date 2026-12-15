import { hostChannel, receiveChannel } from './transfer.js';
import { measureTransfer } from './transfer-details.js';
import {
    authorizeRelay, connect, deadline, failure, incomingChannel, linkedLife, localDescription,
    newConnection, parsePacket, request, send, untilOpen
} from './rtc.js';

function base64url(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function validId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(id);
}

export function readInvitation() {
    const id = location.hash.slice(1);
    return validId(id) ? id : null;
}

function denial(packet) {
    const reason = packet.reason === 'password' ? 'unavailable' : packet.reason;
    const reasons = ['unavailable', 'busy', 'direct', 'transfer', 'idle'];
    return failure(reasons.includes(reason) ? reason : 'network');
}

export async function lookupShare(id, { signal } = {}) {
    if (!validId(id)) throw failure('unavailable');
    const life = linkedLife(signal);
    const clear = deadline(life, 12_000, 'network');
    try {
        const socket = await connect(life);
        const status = await request(socket, { type: 'lookup', id }, life.signal);
        if (status.type !== 'status') throw failure('network');
        return { on: status.on === true && status.protected !== true, relay: status.relay === true };
    } finally {
        clear();
        life.abort();
    }
}

export async function receiveShare(id, { signal, onFile, onProgress, onTransfer,
    onRecovering, onResumed, relay = false }) {
    if (!validId(id)) throw failure('unavailable');
    const checkpoint = {};
    let activeLeg;

    async function receiveLeg(relayOnly) {
        const life = linkedLife(signal);
        activeLeg = life;
        const socket = await connect(life);
        const connected = deadline(life, 50_000, 'direct');
        const join = { type: 'join', id, proof: '' };
        if (relay) join.relay = true;
        const offer = await request(socket, join, life.signal);
        if (offer.type === 'denied') throw denial(offer);
        if (offer.type !== 'offer') throw failure('network');
        socket.addEventListener('message', event => {
            const packet = parsePacket(event);
            life.abort(packet.type === 'denied' ? denial(packet) : failure('network'));
        }, { signal: life.signal });
        const pc = await newConnection(life, relay ? offer.relay : null, { relayOnly });
        await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
        const sdp = await localDescription(pc, life.signal);
        send(socket, { type: 'answer', sdp });
        const channel = await incomingChannel(pc, life.signal);
        if (channel.label !== 'file' || !channel.ordered || channel.maxRetransmits !== null ||
            channel.maxPacketLifeTime !== null) throw failure('direct');
        untilOpen(channel, life.signal, connected);
        const report = onTransfer && (event => {
            if (activeLeg === life && !signal?.aborted) onTransfer(event);
        });
        const reportSaved = offer.transferReport === true ? (bytes, { route, family, transport }) => {
            if (socket.readyState === WebSocket.OPEN) {
                send(socket, { type: 'transfer-saved', bytes, route, family, transport });
            }
        } : undefined;
        const receipt = measureTransfer(pc, report, life.signal,
            relayOnly ? { started: checkpoint.startedAt, received: checkpoint.offset } : undefined, reportSaved);
        let savedReport;
        const result = await receiveChannel(channel, {
            ...receipt,
            recovery: checkpoint,
            signal: life.signal,
            operationSignal: signal,
            getMaxMessageSize: () => pc.sctp?.maxMessageSize,
            onFile(file) {
                receipt.ready?.();
                return onFile(file);
            },
            onStarted(total, offset, resumed) {
                if (resumed) {
                    receipt.ready?.();
                    onResumed?.();
                }
                receipt.onStarted?.(total, offset, resumed);
            },
            onProgress(bytes, total) {
                onProgress?.(bytes, total);
                receipt.onProgress?.(bytes);
            },
            onSaved(bytes) {
                // A failed diagnostic must not turn a verified save into a failed transfer.
                savedReport = receipt.onSaved?.(bytes)?.catch(() => {});
            }
        });
        // Allow the receipt to use the final ICE selection while the ordinary
        // end-of-transfer acknowledgement is already on the data channel.
        await savedReport;
        return result;
    }

    try {
        try {
            return await receiveLeg(false);
        } catch (error) {
            // A confirmed channel failure can also arrive as a sender-side
            // transfer interruption. Each new join repeats normal authorization.
            if (signal?.aborted || !relay || !checkpoint.canResume ||
                (error?.code !== 'route-lost' && error?.code !== 'transfer')) throw error;
        }
        activeLeg.abort();
        onRecovering?.({ started: checkpoint.startedAt, received: checkpoint.offset });
        return await receiveLeg(true);
    } finally {
        activeLeg?.abort();
        if (checkpoint.sink) await checkpoint.sink.abort().catch(() => {});
    }
}

export async function createSender(file, { signal, onSharing, onDownload }) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const owner = base64url(bytes);
    const id = base64url(await crypto.subtle.digest('SHA-256', bytes));
    signal.throwIfAborted();
    const link = new URL('/share/', location.origin);
    link.hash = id;
    const peers = new Map();
    let activeSocket;
    let reconnectDelay = 500;
    let retry;

    function admitPeer(socket) {
        if (peers.size < 4) return true;
        // Only displace a ready tab under actual pressure. The grace period
        // gives a recipient time to choose a destination after seeing the file.
        const cutoff = performance.now() - 60_000;
        let oldest;
        for (const session of peers.values()) {
            if (session.waitingSince !== null && session.waitingSince <= cutoff &&
                (!oldest || session.waitingSince < oldest.waitingSince)) oldest = session;
        }
        if (!oldest) return false;
        peers.delete(oldest.peer);
        oldest.retired = true;
        oldest.receipt?.finish?.('Expired');
        send(socket, { type: 'deny', peer: oldest.peer, reason: 'idle' });
        // Deliver the signaling status before RTC teardown. A start crossing
        // that status is rejected before the first file read.
        deadline(oldest.life, 2000, 'idle');
        return true;
    }

    async function serve(socket, parent, packet, source) {
        const { peer } = packet;
        // A tab-local object joins updates to one row without exposing signaling identifiers.
        const leg = {};
        let history = { leg };
        let replaces;
        const report = onDownload && (receipt => {
            if (history.leg !== leg) return;
            onDownload({ ...receipt, attempt: history, replaces });
            replaces = undefined;
        });
        report?.({ status: 'Connecting' });
        if (!admitPeer(socket)) {
            report?.({ status: 'Busy', denied: true });
            send(socket, { type: 'deny', peer, reason: 'busy' });
            return;
        }
        const life = linkedLife(parent);
        const session = { peer, life, pc: null, waitingSince: null, retired: false };
        peers.set(peer, session);
        const connected = deadline(life, 50_000, 'direct');
        let opened = false;
        let started = false;
        try {
            const relay = packet.relay === true ? await authorizeRelay(socket, peer, life.signal) : null;
            const pc = await newConnection(life, relay);
            session.pc = pc;
            session.receipt = measureTransfer(pc, report, life.signal);
            const channel = pc.createDataChannel('file');
            untilOpen(channel, life.signal, () => {
                opened = true;
                connected();
            });
            const sdp = await localDescription(pc, life.signal);
            send(socket, { type: 'offer', peer, sdp });
            await hostChannel(channel, file, {
                ...session.receipt,
                resumeSource: relay ? source : undefined,
                history,
                onResumeHistory(previous) {
                    // Signaling admission alone cannot identify a previous
                    // download. Merge only after the encrypted prefix proof.
                    replaces = history;
                    history = previous;
                    history.leg = leg;
                },
                onStarted(total, offset, resumed) {
                    started = true;
                    history.started ??= performance.now();
                    session.receipt.onStarted?.(total, offset, resumed, history.started);
                },
                signal: life.signal,
                getMaxMessageSize: () => pc.sctp?.maxMessageSize,
                onWaiting(waiting) {
                    if (session.retired) throw failure('idle');
                    session.waitingSince = waiting ? performance.now() : null;
                    if (waiting) session.receipt.ready?.();
                }
            });
            // The final confirmation has been queued. Leave the guest in
            // control of teardown so it can observe that confirmation.
            deadline(life, 5000, 'unavailable');
            await new Promise(resolve => {
                if (life.signal.aborted) resolve();
                else life.signal.addEventListener('abort', resolve, { once: true });
            });
            if (peers.get(peer) === session && activeSocket === socket && socket.readyState === WebSocket.OPEN) {
                send(socket, { type: 'leave', peer });
            }
        } catch (error) {
            const code = life.signal.reason?.code ?? error?.code;
            const outcomes = { idle: 'Expired', left: started ? 'Interrupted' : 'Disconnected',
                cancelled: 'Cancelled', network: 'Interrupted' };
            const status = outcomes[code] ?? (opened ? 'Interrupted' : 'Connection failed');
            if (session.receipt) session.receipt.finish?.(status);
            else report?.({ status });
            if (peers.get(peer) === session && activeSocket === socket && socket.readyState === WebSocket.OPEN) {
                send(socket, { type: 'deny', peer, reason: opened ? 'transfer' : 'direct' });
            }
        } finally {
            life.abort();
            if (peers.get(peer) === session) peers.delete(peer);
        }
    }

    function dispatch(socket, life, packet, source) {
        switch (packet.type) {
        case 'authorized':
            // The grant is consumed by the requesting peer's authorizeRelay call.
            break;
        case 'join':
            serve(socket, life.signal, packet, source).catch(() => life.abort(failure('network')));
            break;
        case 'answer': {
            const peer = peers.get(packet.peer);
            peer?.pc?.setRemoteDescription({ type: 'answer', sdp: packet.sdp })
                .catch(() => peer.life.abort(failure('direct')));
            break;
        }
        case 'left': {
            const session = peers.get(packet.peer);
            peers.delete(packet.peer);
            session?.life.abort(failure('left'));
            break;
        }
        default:
            life.abort(failure('network'));
        }
    }

    async function register() {
        const life = linkedLife(signal);
        let source;
        try {
            const clear = deadline(life, 15_000, 'network');
            const socket = await connect(life);
            const hosted = await request(socket, { type: 'host', owner }, life.signal);
            life.signal.throwIfAborted();
            if (hosted.type !== 'hosted' || hosted.id !== id) throw failure('network');
            clear();
            const generation = base64url(crypto.getRandomValues(new Uint8Array(32)));
            source = { generation, tickets: new Map() };
            socket.addEventListener('message', event => dispatch(socket, life, parsePacket(event), source), {
                signal: life.signal
            });
            send(socket, { type: 'state', on: true, protected: false });
            activeSocket = socket;
            reconnectDelay = 500;
            onSharing(true);
            await new Promise(resolve => {
                if (life.signal.aborted) resolve();
                else life.signal.addEventListener('abort', resolve, { once: true });
            });
        } catch { /* Re-register while the selected file still belongs to this tab. */ }
        finally {
            activeSocket = undefined;
            source?.tickets.clear();
            life.abort(failure('network'));
            peers.clear();
            if (!signal.aborted) {
                onSharing(false);
                retry = setTimeout(register, reconnectDelay);
                reconnectDelay = Math.min(8000, reconnectDelay * 2);
            }
        }
    }

    retry = setTimeout(register, 0);
    signal.addEventListener('abort', () => clearTimeout(retry), { once: true });
    return link.href;
}
