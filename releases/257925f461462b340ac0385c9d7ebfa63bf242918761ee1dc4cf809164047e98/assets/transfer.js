import {sha256} from '/vendor/noble-hashes/sha2.js';
import {bytesToHex} from '/vendor/noble-hashes/utils.js';

const blockBytes = 1024 * 1024;
const legacy = {frame: 16 * 1024, window: blockBytes, highWater: 0, lowWater: 0};
const pipelined = {frame: 64 * 1024, window: 4 * blockBytes, highWater: 2 * blockBytes, lowWater: blockBytes};
const networkTimeout = 5 * 60 * 1000;

function permitsPipeline(getMaxMessageSize) {
    return getMaxMessageSize?.() >= pipelined.frame;
}

function interrupted() {
    return new Error('The transfer was interrupted.');
}

function invalidTransfer() {
    return new Error('The incoming file transfer was invalid.');
}

function fileInfo(file) {
    if (typeof file.name !== 'string' || file.name.length > 1024
        || !Number.isSafeInteger(file.size) || file.size < 0) {
        throw invalidTransfer();
    }
    const leaf = file.name.split(/[/\\]/).at(-1)
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_');
    const name = leaf && leaf !== '.' && leaf !== '..' ? leaf : 'download';
    return {name, size: file.size};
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
        this.channel.send(data instanceof Uint8Array ? data : JSON.stringify(data));
    }
}

export async function hostChannel(channel, file, {signal, onProgress, onWaiting, onStarted, onSaved, getMaxMessageSize} = {}) {
    const peer = new TransferChannel(channel, signal);
    try {
        await peer.open();
        const info = fileInfo(file);
        const offerPipeline = permitsPipeline(getMaxMessageSize);
        peer.send(offerPipeline ? {type: 'file', ...info, transport: 2} : {type: 'file', ...info});
        onWaiting?.(true);
        const start = await peer.control('start', 0);
        onWaiting?.(false);
        onStarted?.(info.size);
        if (offerPipeline && start.transport === 2) peer.mode = pipelined;

        const hash = sha256.create();
        let sent = 0;
        let saved = 0;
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
            }
            const ack = await peer.control('ack');
            if (ack.offset !== Math.min(info.size, saved + blockBytes) || ack.offset > sent) throw invalidTransfer();
            saved = ack.offset;
            onProgress?.(saved, info.size);
        }
        peer.send({type: 'end', size: sent, sha256: bytesToHex(hash.digest())});
        await peer.control('saved');
        onSaved?.();
        peer.send({type: 'acknowledged'});
    } catch (error) {
        peer.stop(error);
        throw error;
    } finally {
        peer.dispose();
    }
}

export async function receiveChannel(channel, {signal, onFile, onProgress, onStarted, onSaved, getMaxMessageSize}) {
    const peer = new TransferChannel(channel, signal);
    let sink;
    try {
        await peer.open();
        const offer = await peer.control('file');
        const info = fileInfo(offer);
        const selection = Promise.resolve(onFile(info)).then(async destination => {
            if (peer.life.signal.aborted) {
                await destination.abort();
                peer.life.signal.throwIfAborted();
            }
            return destination;
        });
        sink = await peer.whileConnected(selection);
        if (offer.transport === 2 && permitsPipeline(getMaxMessageSize)) peer.mode = pipelined;
        peer.send(peer.mode === pipelined ? {type: 'start', transport: 2} : {type: 'start'});
        onStarted?.(info.size);

        const hash = sha256.create();
        const buffer = new Uint8Array(Math.min(blockBytes, info.size));
        let received = 0;
        while (received < info.size) {
            const length = Math.min(buffer.length, info.size - received);
            for (let offset = 0; offset < length; offset += peer.mode.frame) {
                const frame = await peer.next();
                if (!(frame instanceof ArrayBuffer) || frame.byteLength !== Math.min(peer.mode.frame, length - offset)) {
                    throw invalidTransfer();
                }
                buffer.set(new Uint8Array(frame), offset);
            }
            const block = buffer.subarray(0, length);
            hash.update(block);
            await peer.whileConnected(sink.write(block));
            received += length;
            peer.send({type: 'ack', offset: received});
            onProgress?.(received, info.size);
        }

        const end = await peer.control('end');
        if (end.size !== received || end.sha256 !== bytesToHex(hash.digest())) {
            throw new Error('The file failed its integrity check.');
        }
        peer.life.signal.throwIfAborted();
        const result = await sink.finish();
        sink = null;
        onSaved?.();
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
        if (sink) await sink.abort().catch(() => {});
        throw error;
    } finally {
        peer.dispose();
    }
}
