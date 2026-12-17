import {sha256} from '../vendor/noble-hashes/sha2.js';
import {bytesToHex} from '../vendor/noble-hashes/utils.js';
import { displayName, validSharedAt } from './folder.js';

const blockBytes = 1024 * 1024;
const legacy = {frame: 16 * 1024, window: blockBytes, highWater: 0, lowWater: 0};
const pipelined = {frame: 64 * 1024, window: 4 * blockBytes, highWater: 2 * blockBytes, lowWater: blockBytes};
const networkTimeout = 5 * 60 * 1000;
export const maxTickets = 16;
const generationToken = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ticketToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export const archiveInfo = Object.freeze({name: 'Archive.zip', size: null});

function permitsPipeline(getMaxMessageSize) {
    return getMaxMessageSize?.() >= pipelined.frame;
}

function interrupted() {
    return Object.assign(new Error('The transfer was interrupted.'), {code: 'route-lost'});
}

function routeLoss(error) {
    return error?.code === 'route-lost' || error?.code === 'transfer';
}

function invalidTransfer() {
    return new Error('The incoming file transfer was invalid.');
}

export function fileInfo(file) {
    if (typeof file.name !== 'string' || file.name.length > 1024
        || !Number.isSafeInteger(file.size) || file.size < 0) {
        throw invalidTransfer();
    }
    const leaf = displayName(file.name.split(/[/\\]/).at(-1));
    const name = leaf && leaf !== '.' && leaf !== '..' ? leaf : 'download';
    return {name, size: file.size};
}

// Send the first header immediately. Coalesce small compressor outputs, but
// don't wait for a whole MiB when the input compresses down to very few bytes.
async function* archiveBlocks(file, signal) {
    let first = true;
    let block;
    let used = 0;
    let started;
    for await (const chunk of file.stream(signal)) {
        for (let offset = 0; offset < chunk.length;) {
            signal.throwIfAborted();
            if (!used) {
                block   = new Uint8Array(first ? Math.min(chunk.length, blockBytes) : blockBytes);
                started = performance.now();
            }
            const count = Math.min(chunk.length - offset, block.length - used);
            block.set(chunk.subarray(offset, offset + count), used);
            offset += count;
            used   += count;
            if (used === block.length || performance.now() - started >= 100) {
                yield block.subarray(0, used);
                first = false;
                used  = 0;
            }
        }
    }
    // EOF gives us the exact total before transmitting the remaining bytes.
    // Returning the tail keeps that fact with its replayable iterator result.
    if (used) return block.subarray(0, used);
}

function retireTicket(source, grant) {
    source.tickets.delete(grant.ticket);
    if (grant.archive) {
        clearTimeout(grant.timer);
        grant.archive.abort();
        grant.blocks.return().catch(() => {});
    }
}

export function clearTickets(source) {
    if (!source) return;
    for (const grant of source.tickets.values()) {
        grant.peer?.stop(interrupted());
        retireTicket(source, grant);
    }
}

// A folder can evict a page while its file is transferring. Keep the File
// snapshot with the bounded hash checkpoints so a retry never reopens a path.
function issueTicket(source, hash, history, entry, file, archivePeer) {
    if (!source) return null;
    if (typeof source.generation !== 'string' || !generationToken.test(source.generation)) throw invalidTransfer();
    const now = Date.now();
    for (const grant of source.tickets.values()) {
        if (grant.expires <= now) retireTicket(source, grant);
    }
    if (source.tickets.size >= maxTickets) {
        const retired = [...source.tickets.values()].find(grant => Number.isFinite(grant.expires));
        if (!retired) return null;
        retireTicket(source, retired);
    }
    const states = new Map([[0, {hash: hash.clone()}]]);
    const grant  = {ticket: crypto.randomUUID(), expires: Infinity, states, history};
    if (entry !== undefined) Object.assign(grant, {entry, file});
    if (archivePeer) {
        // The compressor belongs to this download across both possible connections.
        grant.peer    = archivePeer;
        grant.archive = new AbortController();
        grant.blocks  = archiveBlocks(file, grant.archive.signal);
    }
    source.tickets.set(grant.ticket, grant);
    return grant;
}

function discardBefore(grant, offset) {
    for (const key of grant.states.keys()) if (key < offset) grant.states.delete(key);
}

function consumeCheckpoint(source, start, size, fresh, entry, file) {
    if (!source || start.generation !== source.generation || typeof start.ticket !== 'string' || !ticketToken.test(start.ticket) ||
        start.ticket === fresh?.ticket || !Number.isSafeInteger(start.offset) || start.offset < 0 ||
        (size !== null && (start.offset > size || (start.offset !== size && start.offset % blockBytes !== 0))) ||
        typeof start.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(start.sha256)) throw invalidTransfer();
    const grant = source.tickets.get(start.ticket);
    if (!grant || grant.claimed || grant.entry !== entry || (entry !== undefined && grant.file !== file) ||
        !!grant.archive !== (size === null)) throw invalidTransfer();
    if (!grant.archive) source.tickets.delete(start.ticket);
    const hash = grant.states.get(start.offset)?.hash;
    if (!hash || grant.expires <= Date.now() || bytesToHex(hash.clone().digest()) !== start.sha256) {
        throw invalidTransfer();
    }
    return {hash: hash.clone(), grant};
}

// Reads from disk and writes to disk both yield to the event loop. Bound messages
// arriving during those operations even when the other peer ignores flow control.
class TransferChannel {
    constructor(channel, signal, archive) {
        this.channel = channel;
        this.archive = archive;
        this.life = new AbortController();
        this.listeners = new AbortController();
        this.queue = [];
        this.reader = null;
        this.mode = legacy;
        const options = {signal: this.listeners.signal};
        channel.binaryType = 'arraybuffer';
        channel.addEventListener('message', event => this.accept(event.data), options);
        channel.addEventListener('error', () => this.stop(interrupted()), options);
        channel.addEventListener('close', () => this.stop(interrupted()), options);
        signal?.addEventListener('abort', () => this.stop(signal.reason), options);
        if (signal?.aborted) this.stop(signal.reason);
        if (!channel.ordered || channel.maxPacketLifeTime !== null
            || channel.maxRetransmits !== null) {
            this.stop(invalidTransfer());
        }
    }

    stop(reason, notify = this.archive) {
        if (this.life.signal.aborted) return;
        if (notify && !routeLoss(reason) && reason?.code !== 'left' && this.channel.readyState === 'open') {
            // Signal a terminal failure even during a blocked read or write. A
            // bare channel close is indistinguishable from a recoverable loss.
            try { this.send({type: 'stopped'}); } catch { /* The peer may have just left. */ }
        }
        this.life.abort(reason);
        this.queue.length = 0;
        this.reader?.(undefined, reason);
        this.channel.close();
    }

    dispose() {
        this.listeners.abort();
        this.queue.length = 0;
    }

    accept(data) {
        if (this.life.signal.aborted) return;
        const headers = this.archive ? this.mode.window / blockBytes : 0;
        if (this.queue.length >= this.mode.window / this.mode.frame + headers + 1) return this.stop(invalidTransfer());
        if (typeof data === 'string') {
            if (data.length > 4096) return this.stop(invalidTransfer());
            try { data = JSON.parse(data); }
            catch { return this.stop(invalidTransfer()); }
            if (typeof data?.type !== 'string') return this.stop(invalidTransfer());
            if (this.canExpire && data.type === 'idle' && Object.keys(data).length === 1)
                return this.stop(Object.assign(new Error('idle'), {code: 'idle'}));
            if (this.archive && data.type === 'stopped') return this.stop(invalidTransfer(), false);
        } else if (!(data instanceof ArrayBuffer) || data.byteLength > this.mode.frame) {
            return this.stop(invalidTransfer());
        }
        this.canExpire = false;
        if (this.reader) {
            this.reader(data);
        } else {
            this.queue.push(data);
        }
    }

    // Cancel long local operations (including waiting for the user's click)
    // without retaining a promise reaction for every block until disconnection.
    async whileConnected(operation) {
        const signal = this.life.signal;
        let cancel;
        try {
            return await new Promise((resolve, reject) => {
                cancel = () => reject(signal.reason);
                Promise.resolve(operation).then(resolve, reject);
                signal.addEventListener('abort', cancel, {once: true});
                if (signal.aborted) cancel();
            });
        } finally {
            signal.removeEventListener('abort', cancel);
        }
    }

    async open() {
        this.life.signal.throwIfAborted();
        if (this.channel.readyState === 'open') return;
        if (this.channel.readyState !== 'connecting') throw interrupted();
        await this.whileConnected(new Promise(resolve => {
            this.channel.addEventListener('open', resolve, {once: true, signal: this.listeners.signal});
        }));
    }

    async drain() {
        this.life.signal.throwIfAborted();
        if (this.channel.bufferedAmount <= this.mode.highWater) return;
        this.channel.bufferedAmountLowThreshold = this.mode.lowWater;
        const timer = setTimeout(() => this.stop(interrupted()), networkTimeout);
        try {
            await this.whileConnected(new Promise(resolve => {
                this.channel.addEventListener('bufferedamountlow', resolve, {once: true, signal: this.listeners.signal});
            }));
        } finally {
            clearTimeout(timer);
        }
    }

    next(timeout = networkTimeout) {
        this.life.signal.throwIfAborted();
        if (this.queue.length) return this.queue.shift();
        return new Promise((resolve, reject) => {
            const timer = timeout && setTimeout(() => this.stop(interrupted()), timeout);
            this.reader = (data, error) => {
                clearTimeout(timer);
                this.reader = null;
                if (error) reject(error);
                else resolve(data);
            };
        });
    }

    async control(type, timeout) {
        const message = await this.next(timeout);
        if (message instanceof ArrayBuffer || (type && message.type !== type)) throw invalidTransfer();
        return message;
    }

    send(data) {
        this.life.signal.throwIfAborted();
        if (this.channel.readyState !== 'open') throw interrupted();
        try {
            this.channel.send(data instanceof Uint8Array ? data : JSON.stringify(data));
        } catch (error) {
            if (this.channel.readyState !== 'open' || error.name === 'NetworkError') throw interrupted();
            throw error;
        }
    }
}

async function sendBlocks(peer, file, size, hash, grant, saved, onProgress) {
    let sent = saved;
    let done = sent === size;
    const pending = [];
    while (!done || pending.length) {
        while (!done && pending.length < peer.mode.window / blockBytes) {
            // Disk acknowledgements and the local SCTP queue enforce separate
            // bounds. Reading another block requires room in both.
            await peer.drain();
            peer.life.signal.throwIfAborted();
            let bytes;
            if (size === null) {
                // Keep the read itself, including any partially filled block. A
                // replacement channel may arrive before this .next() settles.
                const state = grant.states.get(sent);
                state.next ??= grant.blocks.next();
                const block = await peer.whileConnected(state.next);
                done = block.done;
                if (!block.value) break;
                bytes = block.value;
                if (!Number.isSafeInteger(sent + bytes.length)) throw invalidTransfer();
                const header = {type: 'block', bytes: bytes.length};
                if (done) header.size = sent + bytes.length;
                peer.send(header);
            } else {
                const end = Math.min(size, sent + blockBytes);
                bytes = new Uint8Array(await peer.whileConnected(file.slice(sent, end).arrayBuffer()));
                if (bytes.length !== end - sent) throw new Error('The selected file changed.');
                done = end === size;
            }
            hash.update(bytes);
            for (let offset = 0; offset < bytes.length; offset += peer.mode.frame) {
                peer.send(bytes.subarray(offset, offset + peer.mode.frame));
            }
            sent += bytes.length;
            pending.push(sent);
            if (grant && !grant.states.has(sent)) grant.states.set(sent, {hash: hash.clone()});
        }
        if (!pending.length) break;
        const ack = await peer.control('ack');
        peer.life.signal.throwIfAborted();
        if (ack.offset !== pending.shift()) throw invalidTransfer();
        if (grant) discardBefore(grant, ack.offset);
        onProgress?.(ack.offset, size);
    }
    return sent;
}

export async function hostChannel(channel, file, {
    signal, onProgress, onWaiting, onStarted, onSaved, getMaxMessageSize,
    resumeSource, history, onResumeHistory, entry, resumeTicket, archive = false, sharedAt
} = {}) {
    const peer = new TransferChannel(channel, signal, archive);
    let grant;
    try {
        await peer.open();
        peer.life.signal.throwIfAborted();
        const info = archive ? archiveInfo : fileInfo(file);
        const offerPipeline = permitsPipeline(getMaxMessageSize);
        let hash = sha256.create();
        const offer = archive ? {type: 'archive', version: 1, ...info} : {type: 'file', ...info};
        if (!archive && validSharedAt(sharedAt)) offer.sharedAt = sharedAt;
        if (offerPipeline) offer.transport = 2;
        if (resumeTicket !== undefined) {
            const previous = resumeSource?.tickets.get(resumeTicket);
            if (!previous || previous.claimed || previous.entry !== entry || previous.file !== file ||
                previous.expires <= Date.now() || !!previous.archive !== archive) {
                throw invalidTransfer();
            }
            Object.assign(offer, {generation: resumeSource.generation, ticket: resumeTicket});
        } else {
            grant = issueTicket(resumeSource, hash, history, entry, file, archive && peer);
            if (archive && !grant) throw invalidTransfer();
            if (grant) Object.assign(offer, {generation: resumeSource.generation, ticket: grant.ticket});
        }
        peer.send(offer);
        onWaiting?.(true);
        // A folder recipient requests this channel only after choosing a destination.
        const start = await peer.control('start', entry === undefined ? 0 : 30_000);
        peer.life.signal.throwIfAborted();
        onWaiting?.(false);
        if (offerPipeline && start.transport === 2) peer.mode = pipelined;

        const resumed = Object.hasOwn(start, 'offset') || Object.hasOwn(start, 'sha256');
        if (resumeTicket !== undefined && !resumed) throw invalidTransfer();
        if (resumed) {
            if (entry !== undefined && start.ticket !== resumeTicket) throw invalidTransfer();
            const checkpoint = consumeCheckpoint(resumeSource, start, info.size, grant, entry, file);
            hash = checkpoint.hash;
            if (archive) {
                // A proven reconnect can precede the old sender's disconnect.
                // Claim once, before either connection can pull another block.
                grant = checkpoint.grant;
                clearTimeout(grant.timer);
                grant.claimed = true;
                grant.expires = Infinity;
                grant.peer?.stop(interrupted());
                grant.peer = peer;
                discardBefore(grant, start.offset);
            }
            onResumeHistory?.(checkpoint.grant.history);
            peer.send({type: 'resumed', offset: start.offset});
        } else if (archive || Object.hasOwn(start, 'ticket') || Object.hasOwn(start, 'generation')) {
            if (!grant || start.ticket !== grant.ticket || start.generation !== resumeSource.generation) throw invalidTransfer();
        }
        if (grant && !archive && (resumed || !start.ticket)) {
            resumeSource.tickets.delete(grant.ticket);
            grant = null;
        }
        const saved = resumed ? start.offset : 0;
        onStarted?.(info.size, saved, resumed);
        const sent = await sendBlocks(peer, file, info.size, hash, grant, saved, onProgress);
        peer.send({type: 'end', size: sent, sha256: bytesToHex(hash.digest())});
        await peer.control('saved');
        if (archive && grant.peer !== peer) throw interrupted();
        if (grant) retireTicket(resumeSource, grant);
        onSaved?.(sent);
        peer.send({type: 'acknowledged'});
    } catch (error) {
        if (grant && (resumeSource.tickets.get(grant.ticket) !== grant || (archive && grant.peer !== peer))) {
            grant = null;
        }
        if (grant && !grant.claimed && (routeLoss(error) || error?.code === 'left')) {
            grant.expires = Date.now() + networkTimeout;
            if (archive) {
                grant.peer = null;
                grant.timer = setTimeout(() => retireTicket(resumeSource, grant), networkTimeout);
            }
        } else {
            if (grant) retireTicket(resumeSource, grant);
            // A capable receiver can distinguish a source/protocol failure from
            // a disappearing route if the channel is still usable.
            if (resumeSource && !archive && !peer.life.signal.aborted && channel.readyState === 'open') {
                try { peer.send({type: 'stopped'}); } catch { /* The peer may have just left. */ }
            }
        }
        peer.stop(error);
        throw error;
    } finally {
        peer.dispose();
    }
}

async function writeBlock(state, block, writes, operationSignal) {
    try {
        await state.sink.write(block);
        if (writes.aborted) return;
        operationSignal?.throwIfAborted();
        state.hash.update(block);
        state.offset += block.length;
    } catch (error) {
        state.canResume = false;
        throw error;
    }
}

async function settleWrite(writing, signal) {
    let timer;
    let cancel;
    try {
        await new Promise((resolve, reject) => {
            cancel = () => reject(signal.reason);
            timer = setTimeout(() => reject(new Error('The destination did not finish writing.')), networkTimeout);
            writing.then(resolve, reject);
            signal?.addEventListener('abort', cancel, {once: true});
            if (signal?.aborted) cancel();
        });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

export async function receiveChannel(channel, {
    signal, operationSignal, onFile, onProgress, onStarted, onSaved, getMaxMessageSize, recovery, archive = false
}) {
    const peer = new TransferChannel(channel, signal, archive);
    const state = recovery ?? {};
    const resumed = !!state.sink;
    const writes = new AbortController();
    let writing;
    try {
        if (resumed && !state.canResume) throw invalidTransfer();
        state.canResume = false;
        await peer.open();
        const offer = await peer.control(archive ? 'archive' : 'file');
        const info  = archive ? archiveInfo : fileInfo(offer);
        const capable = !!recovery && typeof offer.generation === 'string' && generationToken.test(offer.generation) &&
            typeof offer.ticket === 'string' && ticketToken.test(offer.ticket);
        if (archive && (!capable || offer.version !== 1 || offer.name !== info.name || offer.size !== null ||
            (resumed && offer.ticket !== state.ticket))) throw invalidTransfer();
        const start = {type: 'start'};
        if (resumed) {
            if (!capable || offer.generation !== state.generation ||
                info.name !== state.name || info.size !== state.size) throw invalidTransfer();
            Object.assign(start, {generation: state.generation, ticket: state.ticket,
                offset: state.offset, sha256: bytesToHex(state.hash.clone().digest())});
        } else {
            const sharedAt = !archive && validSharedAt(offer.sharedAt) ? offer.sharedAt : undefined;
            // A standalone file waits on this channel for the user's click.
            // A folder always expires on its separate browsing channel.
            peer.canExpire = !archive && channel.label === 'file';
            const selection = Promise.resolve(onFile(info, sharedAt)).then(destination => {
                // Claim the writer here. A disconnect can reject whileConnected
                // between this callback and its caller's next await continuation.
                if (peer.life.signal.aborted) return destination.abort();
                state.sink = destination;
            });
            await peer.whileConnected(selection);
            Object.assign(state, info, {offset: 0, hash: sha256.create()});
            if (capable) {
                Object.assign(state, {generation: offer.generation, ticket: offer.ticket, canResume: true});
                Object.assign(start, {generation: state.generation, ticket: state.ticket});
            }
        }
        if (offer.transport === 2 && permitsPipeline(getMaxMessageSize)) {
            peer.mode = pipelined;
            start.transport = 2;
        }
        peer.send(start);
        if (resumed) {
            const confirmed = await peer.control('resumed');
            if (confirmed.offset !== state.offset) throw invalidTransfer();
        } else {
            state.startedAt = performance.now();
        }
        onStarted?.(info.size, state.offset, resumed);

        const buffer = new Uint8Array(archive ? blockBytes : Math.min(blockBytes, info.size));
        let end;
        while (archive || state.offset < info.size) {
            let length;
            if (archive) {
                const header = await peer.control();
                if (header.type === 'end') {
                    end = header;
                    break;
                }
                length = header.bytes;
                if (header.type !== 'block' || !Number.isSafeInteger(length) || length < 1 ||
                    length > blockBytes || !Number.isSafeInteger(state.offset + length)) throw invalidTransfer();
                // A reconnect may replay the final block. Keep the learned
                // total separate from the original unknown-size offer.
                if (state.archiveTotal !== undefined && header.size !== state.archiveTotal) throw invalidTransfer();
                if (header.size !== undefined) {
                    if (header.size !== state.offset + length) throw invalidTransfer();
                    state.archiveTotal = header.size;
                    onProgress?.(state.offset, state.archiveTotal);
                }
            } else {
                length = Math.min(buffer.length, info.size - state.offset);
            }
            for (let offset = 0; offset < length; offset += peer.mode.frame) {
                const frame = await peer.next();
                if (!(frame instanceof ArrayBuffer) || frame.byteLength !== Math.min(peer.mode.frame, length - offset)) {
                    throw invalidTransfer();
                }
                buffer.set(new Uint8Array(frame), offset);
            }
            const block = buffer.subarray(0, length);
            writing = writeBlock(state, block, writes.signal, operationSignal);
            await peer.whileConnected(writing);
            writing = null;
            peer.send({type: 'ack', offset: state.offset});
            onProgress?.(state.offset, state.archiveTotal ?? info.size);
        }

        end ??= await peer.control('end');
        if (end.size !== state.offset || (state.archiveTotal !== undefined && end.size !== state.archiveTotal) ||
            end.sha256 !== bytesToHex(state.hash.clone().digest())) {
            throw new Error('The file failed its integrity check.');
        }
        // A block flushed before EOF leaves no final payload to carry the size.
        if (archive && state.archiveTotal === undefined) onProgress?.(state.offset, end.size);
        peer.life.signal.throwIfAborted();
        operationSignal?.throwIfAborted();
        state.canResume = false;
        // Once the verified commit begins, let the local writer decide success
        // even if the host goes away before the final acknowledgement.
        const result = await state.sink.finish(state.offset);
        state.sink = null;
        onSaved?.(state.offset);
        // The verified file is already saved if the last acknowledgement is lost.
        try {
            peer.send({type: 'saved'});
            await peer.control('acknowledged', 5000);
        } catch {
            peer.stop(interrupted());
        }
        return result;
    } catch (error) {
        peer.stop(error);
        let reason = error;
        if (state.canResume && routeLoss(error)) {
            // A write already accepted by the destination may finish after the
            // channel closes. Its hash and offset must settle before a rejoin.
            try {
                operationSignal?.throwIfAborted();
                if (writing) await settleWrite(writing, operationSignal);
            } catch (settleError) {
                state.canResume = false;
                reason = settleError;
            }
        } else {
            state.canResume = false;
        }
        if (!recovery && state.sink) await state.sink.abort().catch(() => {});
        throw reason;
    } finally {
        writes.abort();
        peer.dispose();
    }
}
