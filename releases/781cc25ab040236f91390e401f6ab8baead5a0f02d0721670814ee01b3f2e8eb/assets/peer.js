import { archiveEntries } from './folder.js';
import { hostFolderChannel, receiveFolderChannel } from './folder-channel.js';
import { archiveInfo, clearTickets, hostChannel, receiveChannel } from './transfer.js';
import { measureTransfer } from './transfer-details.js';
import {
    authorizeRelay, connect, deadline, failure, incomingChannel, linkedLife,
    newConnection, parsePacket, request, send, sendDescription, untilOpen, waitForOpen, whileLive
} from './rtc.js';

function base64url(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function validId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(id);
}

export function isFolderInvitation(hash = location.hash) {
    return hash.endsWith('~folder') && validId(hash.slice(1, -7));
}

export function readInvitation() {
    const id = isFolderInvitation() ? location.hash.slice(1, -7) : location.hash.slice(1);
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

async function applyDescription(pc, signal, { type, sdp }) {
    await whileLive(pc.setRemoteDescription({ type, sdp }), signal);
    return pc;
}

// Candidates can arrive while the guest fetches its configuration or either
// browser installs the SDP. WebRTC orders additions to the single data m-line.
function addCandidate(remote, life, candidate) {
    remote.then(pc => {
        if (!life.signal.aborted) return pc.addIceCandidate({ candidate, sdpMLineIndex: 0 });
    }).catch(error => {
        // One unusable address must not interrupt a working pair. The ICE
        // state and connection deadline cover failure of all routes.
        if (error.name !== 'OperationError') life.abort(failure('direct'));
    });
}

async function joinPeer(id, { signal, relay, folder, relayOnly, onRootChange }) {
    if (!validId(id)) throw failure('unavailable');
    const life = linkedLife(signal);
    try {
        const socket = await connect(life);
        const connected = deadline(life, 50_000, 'direct');
        const join = { type: 'join', id, proof: '', trickle: true };
        if (relay) join.relay = true;
        const offer = await request(socket, join, life.signal);
        if (offer.type === 'denied') throw denial(offer);
        if (offer.type !== 'offer') throw failure('network');
        if ((offer.folder === true) !== folder) throw failure('unavailable');
        const trickle = offer.trickle === true;
        const remote = newConnection(life, relay ? offer.relay : null, { relayOnly })
            .then(pc => applyDescription(pc, life.signal, offer));
        socket.addEventListener('message', event => {
            const packet = parsePacket(event);
            if (trickle && packet.type === 'candidate') return addCandidate(remote, life, packet.candidate);
            const reason = packet.type === 'denied' ? denial(packet) : failure('network');
            life.abort(folder && reason.code === 'transfer' ? failure('route-lost') : reason);
        }, { signal: life.signal });
        const pc = await remote;
        await sendDescription(pc, life, socket, { type: 'answer' }, trickle);
        const channel = await incomingChannel(pc, life.signal);
        if (channel.label !== (folder ? 'folder' : 'file') || !channel.ordered || channel.maxRetransmits !== null ||
            channel.maxPacketLifeTime !== null) throw failure('direct');
        let sequence = 0;
        const reportSaved = offer.transferReport === true ? (bytes, { route, family, transport }) => {
            if (socket.readyState === WebSocket.OPEN) {
                const report = { type: 'transfer-saved', bytes, route, family, transport };
                if (folder) report.sequence = ++sequence;
                send(socket, report);
            }
        } : undefined;
        const peer = { life, pc, channel, reportSaved };
        if (folder) {
            peer.browser = receiveFolderChannel(channel, { life, pc, onRootChange });
            await waitForOpen(channel, life.signal);
            connected();
        } else {
            untilOpen(channel, life.signal, connected);
        }
        life.signal.throwIfAborted();
        return peer;
    } catch (error) {
        life.abort(error);
        throw error;
    }
}

export function receiveShare(id, options) {
    return downloadFile(id, options);
}

export async function openFolder(id, { signal, relay = false, onRootChange }) {
    const peer = await joinPeer(id, { signal, relay, folder: true, onRootChange });
    let busy = false;
    return {
        signal: peer.life.signal,
        list: peer.browser.list,
        folders: peer.browser.folders,
        thumbnail: peer.browser.thumbnail,
        accept: peer.browser.accept,
        close: () => peer.life.abort(failure('cancelled')),
        async download(entry, options) {
            peer.life.signal.throwIfAborted();
            if (busy) throw failure('busy');
            busy = true;
            try {
                return await downloadFile(id, { ...options, relay }, peer, entry);
            } finally {
                busy = false;
            }
        }
    };
}

async function downloadFile(id, { signal, onFile, onProgress, onTransfer, onRecovering, onResumed, relay = false },
    browser, entry) {
    const archive = Array.isArray(entry);
    const checkpoint = {};
    let activeLeg;

    async function receiveLeg(reconnecting) {
        const peer = browser && !reconnecting
            ? browser
            : await joinPeer(id, { signal, relay, relayOnly: reconnecting && relay, folder: !!browser });
        const { pc, reportSaved } = peer;
        const life = linkedLife(peer.life.signal);
        const cancel = () => life.abort(signal.reason);
        signal?.addEventListener('abort', cancel, { once: true, signal: life.signal });
        if (signal?.aborted) cancel();
        activeLeg = life;
        let channel;
        try {
            life.signal.throwIfAborted();
            if (!peer.browser) channel = peer.channel;
            else if (archive) channel = await peer.browser.archive(entry, checkpoint.ticket, life.signal);
            else channel = await peer.browser.file(entry, checkpoint.ticket, life.signal);
            const report = onTransfer && (event => {
                if (activeLeg === life && !signal?.aborted) onTransfer(event);
            });
            const receipt = measureTransfer(pc, report, life.signal,
                reconnecting ? { started: checkpoint.startedAt, received: checkpoint.offset } : undefined, reportSaved);
            let savedReport;
            const result = await receiveChannel(channel, {
                ...receipt,
                archive,
                recovery: checkpoint,
                signal: life.signal,
                operationSignal: signal,
                getMaxMessageSize: () => pc.sctp?.maxMessageSize,
                onFile(file, sharedAt) {
                    receipt.ready?.();
                    return onFile(file, sharedAt);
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
        } finally {
            activeLeg = undefined;
            channel?.close();
            life.abort();
            if (peer !== browser) peer.life.abort();
        }
    }

    try {
        try {
            return await receiveLeg(false);
        } catch (error) {
            // Archive tickets also work on direct-only shares. Every replacement
            // peer repeats normal authorization before presenting the ticket.
            if (signal?.aborted || (!archive && !relay) || !checkpoint.canResume ||
                (error?.code !== 'route-lost' && error?.code !== 'transfer')) throw error;
        }
        browser?.life.abort(failure('route-lost'));
        onRecovering?.({ started: checkpoint.startedAt, received: checkpoint.offset });
        return await receiveLeg(true);
    } finally {
        if (checkpoint.sink) await checkpoint.sink.abort().catch(() => {});
    }
}

// Browsing consumes one peer, but each file has an independent history row.
// A verified resume continues the original attempt across peer replacement.
function downloadAttempt(onDownload) {
    const leg = {};
    let history = { leg };
    let replaces;
    let receipt;
    let started = false;
    const report = onDownload && (event => {
        if (history.leg !== leg) return;
        onDownload({ ...event, attempt: history, replaces });
        replaces = undefined;
    });
    report?.({ status: 'Connecting' });
    return {
        denied() { report?.({ status: 'Busy', denied: true }); },
        failed(code, opened) {
            const outcomes = { idle: 'Expired', left: started ? 'Interrupted' : 'Disconnected',
                cancelled: 'Cancelled', network: 'Interrupted' };
            const status = outcomes[code] ?? (opened ? 'Interrupted' : 'Connection failed');
            if (receipt) receipt.finish?.(status);
            else report?.({ status });
        },
        send(session, channel, file, options) {
            const { pc } = session;
            receipt = measureTransfer(pc, report, options.signal);
            return hostChannel(channel, file, {
                ...receipt,
                ...options,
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
                    receipt.onStarted?.(total, offset, resumed, history.started);
                },
                getMaxMessageSize: () => pc.sctp?.maxMessageSize,
                onWaiting(waiting) {
                    if (session.retired) throw failure('idle');
                    if (options.entry === undefined) session.waitingSince = waiting ? performance.now() : null;
                    if (waiting) receipt.ready?.();
                }
            });
        }
    };
}

function waitForDisconnect(signal) {
    return new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
    });
}

function archiveFile(roots) {
    return {
        ...archiveInfo,
        async *stream(signal) {
            const { archiveChunks } = await import('./archive.js');
            signal.throwIfAborted();
            yield* archiveChunks(archiveEntries(roots, signal), signal);
        }
    };
}

export async function createSender(file, { signal, onSharing, onDownload, folder = false, sharedAt }) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const owner = base64url(bytes);
    const id = base64url(await crypto.subtle.digest('SHA-256', bytes));
    signal.throwIfAborted();
    const link = new URL('/share/', location.origin);
    link.hash = folder ? id + '~folder' : id;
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
        oldest.attempt?.failed('idle', true);
        send(socket, { type: 'deny', peer: oldest.peer, reason: 'idle' });
        // Deliver the signaling status before RTC teardown. A start crossing
        // that status is rejected before the first file read.
        deadline(oldest.life, 2000, 'idle');
        return true;
    }

    async function serve(socket, parent, packet, source) {
        const { peer } = packet;
        const attempt = folder ? null : downloadAttempt(onDownload);
        if (!admitPeer(socket)) {
            attempt?.denied();
            send(socket, { type: 'deny', peer, reason: 'busy' });
            return;
        }
        const life = linkedLife(parent);
        const session = { peer, life, attempt, pc: null, waitingSince: null, retired: false };
        peers.set(peer, session);
        const connected = deadline(life, 50_000, 'direct');
        let opened = false;
        try {
            const relay = packet.relay === true ? await authorizeRelay(socket, peer, life.signal) : null;
            const pc = await newConnection(life, relay);
            session.pc = pc;
            const channel = pc.createDataChannel(folder ? 'folder' : 'file');
            untilOpen(channel, life.signal, () => {
                opened = true;
                connected();
            });
            const offer = { type: 'offer', peer };
            if (folder) offer.folder = true;
            await sendDescription(pc, life, socket, offer, packet.trickle === true);
            if (folder) {
                const browser = file.open(life.signal);
                async function sendEntry(stream, entry, resumeTicket, signal, roots) {
                    if (session.retired) throw failure('idle');
                    const archive      = entry === 'archive';
                    const resumeSource = archive || relay ? source : undefined;
                    let selected;
                    if (resumeTicket !== undefined) selected = resumeSource?.tickets.get(resumeTicket)?.file;
                    else selected = archive ? archiveFile(roots) : browser.getFile(entry);
                    if (!selected) throw failure('unavailable');
                    const child = downloadAttempt(onDownload);
                    try {
                        await child.send(session, stream, selected, {
                            signal, archive, resumeSource, entry, resumeTicket
                        });
                    } catch (error) {
                        child.failed(signal.reason?.code ?? error?.code, true);
                        throw error;
                    }
                }
                hostFolderChannel(channel, {
                    life, pc, session: browser, sharedAt,
                    onWaiting(waiting) {
                        session.waitingSince = waiting ? performance.now() : null;
                    },
                    onDownload: sendEntry,
                    async onThumbnail(file, signal) {
                        if (session.retired) throw failure('idle');
                        const { createThumbnail } = await import('./thumbnail.js');
                        signal.throwIfAborted();
                        return createThumbnail(file, signal);
                    },
                    onArchive(stream, roots, resumeTicket, signal) {
                        return sendEntry(stream, 'archive', resumeTicket, signal, roots);
                    }
                });
            } else {
                await attempt.send(session, channel, file, {
                    signal: life.signal, sharedAt, resumeSource: relay ? source : undefined
                });
                // The final confirmation has been queued. Leave the guest in
                // control of teardown so it can observe that confirmation.
                deadline(life, 5000, 'unavailable');
            }
            await waitForDisconnect(life.signal);
            if (peers.get(peer) === session && activeSocket === socket && socket.readyState === WebSocket.OPEN) {
                // The host can detect a route loss before the guest does. Preserve
                // the same recovery decision if signaling beats the RTC close event.
                if (folder && life.signal.reason?.code === 'route-lost')
                    send(socket, { type: 'deny', peer, reason: 'transfer' });
                else send(socket, { type: 'leave', peer });
            }
        } catch (error) {
            attempt?.failed(life.signal.reason?.code ?? error?.code, opened);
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
            if (!peer) break;
            peer.remote = applyDescription(peer.pc, peer.life.signal, packet);
            peer.remote.catch(() => peer.life.abort(failure('direct')));
            break;
        }
        case 'candidate': {
            const peer = peers.get(packet.peer);
            if (peer) addCandidate(peer.remote, peer.life, packet.candidate);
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
            await waitForDisconnect(life.signal);
        } catch { /* Re-register while the selected file still belongs to this tab. */ }
        finally {
            activeSocket = undefined;
            clearTickets(source);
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
