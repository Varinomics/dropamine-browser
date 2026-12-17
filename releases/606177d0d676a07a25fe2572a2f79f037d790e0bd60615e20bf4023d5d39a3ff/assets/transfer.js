import {sha256} from '/vendor/noble-hashes/sha2.js';
import {bytesToHex} from '/vendor/noble-hashes/utils.js';

const blockBytes = 1024 * 1024;
const legacy = {frame: 16 * 1024, window: blockBytes, highWater: 0, lowWater: 0};
const pipelined = {frame: 64 * 1024, window: 4 * blockBytes, highWater: 2 * blockBytes, lowWater: blockBytes};
const networkTimeout = 5 * 60 * 1000;
const maxTickets = 16;
const generationToken = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ticketToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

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
    const leaf = file.name.split(/[/\\]/).at(-1)
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_');
    const name = leaf && leaf !== '.' && leaf !== '..' ? leaf : 'download';
    return {name, size: file.size};
}

// A folder can evict a page while its file is transferring. Keep the File
// snapshot with the bounded hash checkpoints so a retry never reopens a path.
function issueTicket(source, hash, history, entry, file) {
    if (!source) return null;
    if (typeof source.generation !== 'string' || !generationToken.test(source.generation)) throw invalidTransfer();
    const now = Date.now();
    for (const [key, grant] of source.tickets) {
        if (grant.expires <= now) source.tickets.delete(key);
    }
    if (source.tickets.size >= maxTickets) {
        const retired = [...source.tickets.values()].find(grant => Number.isFinite(grant.expires));
        if (!retired) return null;
        source.tickets.delete(retired.ticket);
    }
    const grant = {ticket: crypto.randomUUID(), expires: Infinity, states: new Map([[0, hash.clone()]]), history};
    if (entry !== undefined) Object.assign(grant, {entry, file});
    source.tickets.set(grant.ticket, grant);
    return grant;
}

function consumeCheckpoint(source, start, size, fresh, entry, file) {
    if (!source || start.generation !== source.generation || typeof start.ticket !== 'string' || !ticketToken.test(start.ticket) ||
        start.ticket === fresh?.ticket || !Number.isSafeInteger(start.offset) || start.offset < 0 ||
        start.offset > size || (start.offset !== size && start.offset % blockBytes !== 0) ||
        typeof start.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(start.sha256)) throw invalidTransfer();
    const grant = source.tickets.get(start.ticket);
    if (!grant || grant.entry !== entry || (entry !== undefined && grant.file !== file)) throw invalidTransfer();
    source.tickets.delete(start.ticket);
    const hash = grant.states.get(start.offset);
    if (!hash || grant.expires <= Date.now() || bytesToHex(hash.clone().digest()) !== start.sha256) {
        throw invalidTransfer();
    }
    return {hash: hash.clone(), history: grant.history};
}

// Reads from disk and writes to disk both yield to the event loop. Bound messages
// arriving during those operations even when the other peer ignores flow control.
class TransferChannel {
    constructor(channel, signal) {
        this.channel = channel;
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

    stop(reason) {
        if (this.life.signal.aborted) return;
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
        const valid = typeof data === 'string' ? data.length <= 4096
            : data instanceof ArrayBuffer && data.byteLength <= this.mode.frame;
        if (!valid || this.queue.length >= this.mode.window / this.mode.frame + 1) {
            this.stop(invalidTransfer());
        } else if (this.reader) {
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
        const data = await this.next(timeout);
        if (typeof data !== 'string') throw invalidTransfer();
        const message = JSON.parse(data);
        if (message?.type !== type) throw invalidTransfer();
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

export async function hostChannel(channel, file, {
    signal, onProgress, onWaiting, onStarted, onSaved, getMaxMessageSize,
    resumeSource, history, onResumeHistory, entry, resumeTicket
} = {}) {
    const peer = new TransferChannel(channel, signal);
    let grant;
    try {
        await peer.open();
        const info = fileInfo(file);
        const offerPipeline = permitsPipeline(getMaxMessageSize);
        let hash = sha256.create();
        const offer = {type: 'file', ...info};
        if (offerPipeline) offer.transport = 2;
        if (resumeTicket !== undefined) {
            const previous = resumeSource?.tickets.get(resumeTicket);
            if (!previous || previous.entry !== entry || previous.file !== file || previous.expires <= Date.now()) {
                throw invalidTransfer();
            }
            Object.assign(offer, {generation: resumeSource.generation, ticket: resumeTicket});
        } else {
            grant = issueTicket(resumeSource, hash, history, entry, file);
            if (grant) Object.assign(offer, {generation: resumeSource.generation, ticket: grant.ticket});
        }
        peer.send(offer);
        onWaiting?.(true);
        // A folder recipient requests this channel only after choosing a destination.
        const start = await peer.control('start', entry === undefined ? 0 : 30_000);
        onWaiting?.(false);
        if (offerPipeline && start.transport === 2) peer.mode = pipelined;

        const resumed = Object.hasOwn(start, 'offset') || Object.hasOwn(start, 'sha256');
        if (resumeTicket !== undefined && !resumed) throw invalidTransfer();
        if (resumed) {
            if (entry !== undefined && start.ticket !== resumeTicket) throw invalidTransfer();
            const checkpoint = consumeCheckpoint(resumeSource, start, info.size, grant, entry, file);
            hash = checkpoint.hash;
            onResumeHistory?.(checkpoint.history);
            peer.send({type: 'resumed', offset: start.offset});
        } else if (Object.hasOwn(start, 'ticket') || Object.hasOwn(start, 'generation')) {
            if (!grant || start.ticket !== grant.ticket || start.generation !== resumeSource.generation) throw invalidTransfer();
        }
        if (grant && (resumed || !start.ticket)) {
            resumeSource.tickets.delete(grant.ticket);
            grant = null;
        }
        let saved = resumed ? start.offset : 0;
        let sent = saved;
        onStarted?.(info.size, saved, resumed);
        while (saved < info.size) {
            while (sent < info.size && sent - saved < peer.mode.window) {
                // Disk acknowledgements and the local SCTP queue enforce separate
                // bounds. Reading another block requires room in both.
                await peer.drain();
                const end = Math.min(info.size, sent + blockBytes);
                const bytes = new Uint8Array(await peer.whileConnected(file.slice(sent, end).arrayBuffer()));
                if (bytes.length !== end - sent) throw new Error('The selected file changed.');
                hash.update(bytes);
                for (let offset = 0; offset < bytes.length; offset += peer.mode.frame) {
                    peer.send(bytes.subarray(offset, offset + peer.mode.frame));
                }
                sent = end;
                grant?.states.set(sent, hash.clone());
            }
            const ack = await peer.control('ack');
            if (ack.offset !== Math.min(info.size, saved + blockBytes) || ack.offset > sent) throw invalidTransfer();
            saved = ack.offset;
            if (grant) {
                for (const offset of grant.states.keys()) if (offset < saved) grant.states.delete(offset);
            }
            onProgress?.(saved, info.size);
        }
        peer.send({type: 'end', size: sent, sha256: bytesToHex(hash.digest())});
        await peer.control('saved');
        if (grant) resumeSource.tickets.delete(grant.ticket);
        onSaved?.();
        peer.send({type: 'acknowledged'});
    } catch (error) {
        if (grant && (routeLoss(error) || error?.code === 'left')) {
            grant.expires = Date.now() + networkTimeout;
        } else {
            if (grant) resumeSource.tickets.delete(grant.ticket);
            // A capable receiver can distinguish a source/protocol failure from
            // a disappearing route if the channel is still usable.
            if (resumeSource && !peer.life.signal.aborted && channel.readyState === 'open') {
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
    signal, operationSignal, onFile, onProgress, onStarted, onSaved, getMaxMessageSize, recovery
}) {
    const peer = new TransferChannel(channel, signal);
    const state = recovery ?? {};
    const resumed = !!state.sink;
    const writes = new AbortController();
    let writing;
    try {
        if (resumed && !state.canResume) throw invalidTransfer();
        state.canResume = false;
        await peer.open();
        const offer = await peer.control('file');
        const info = fileInfo(offer);
        const capable = !!recovery && typeof offer.generation === 'string' && generationToken.test(offer.generation) &&
            typeof offer.ticket === 'string' && ticketToken.test(offer.ticket);
        const start = {type: 'start'};
        if (resumed) {
            if (!capable || offer.generation !== state.generation ||
                info.name !== state.name || info.size !== state.size) throw invalidTransfer();
            Object.assign(start, {generation: state.generation, ticket: state.ticket,
                offset: state.offset, sha256: bytesToHex(state.hash.clone().digest())});
        } else {
            const selection = Promise.resolve(onFile(info)).then(destination => {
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

        const buffer = new Uint8Array(Math.min(blockBytes, info.size));
        while (state.offset < info.size) {
            const length = Math.min(buffer.length, info.size - state.offset);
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
            onProgress?.(state.offset, info.size);
        }

        const end = await peer.control('end');
        if (end.size !== state.offset || end.sha256 !== bytesToHex(state.hash.clone().digest())) {
            throw new Error('The file failed its integrity check.');
        }
        peer.life.signal.throwIfAborted();
        operationSignal?.throwIfAborted();
        state.canResume = false;
        // Once the verified commit begins, let the local writer decide success
        // even if the host goes away before the final acknowledgement.
        const result = await state.sink.finish();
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
