import { maxLocationBytes, maxPageBytes, parsePage } from './folder.js';
import { deadline, failure, linkedLife, untilOpen } from './rtc.js';

const encoder = new TextEncoder();
const frameBytes = 16 * 1024;
const maxControlBytes = 2 * maxLocationBytes + 512; // Includes JSON quoting of an opaque location.

function send(channel, packet) {
    if (channel.readyState !== 'open' || channel.bufferedAmount > 2 * maxPageBytes) throw failure('route-lost');
    channel.send(JSON.stringify(packet));
}

// A quiet folder can stay open indefinitely. Probe over the same encrypted route
// so that a suspended or vanished host cannot strand the last listing on screen.
function watch(channel, life, receive) {
    const { signal } = life;
    const lost = () => life.abort(failure('route-lost'));
    channel.binaryType = 'arraybuffer';
    channel.addEventListener('close', lost, { signal });
    channel.addEventListener('error', lost, { signal });
    let responseDue;
    let interval;
    untilOpen(channel, signal, () => {
        interval = setInterval(() => {
            if (responseDue) return;
            try {
                send(channel, { type: 'ping' });
                responseDue = deadline(life, 90_000, 'route-lost');
            } catch { lost(); }
        }, 20_000);
    });
    signal.addEventListener('abort', () => {
        clearInterval(interval);
        channel.close();
    }, { once: true });
    channel.addEventListener('message', ({ data }) => {
        try {
            if (data instanceof ArrayBuffer) return receive(data);
            if (typeof data !== 'string' || data.length > maxControlBytes ||
                encoder.encode(data).length > maxControlBytes) throw failure('transfer');
            const packet = JSON.parse(data);
            if (packet.type === 'ping') return send(channel, { type: 'pong' });
            if (packet.type === 'pong' && responseDue) {
                responseDue();
                responseDue = undefined;
                return;
            }
            if (!Number.isSafeInteger(packet.request) || packet.request <= 0) throw failure('transfer');
            receive(packet);
        } catch { life.abort(failure('transfer')); }
    }, { signal });
}

// File requests are ordered with navigation. Pin the choice before a subsequent
// page replaces its IDs, then put the independent byte stream on its own channel.
export function hostFolderChannel(channel, { life, pc, session, onWaiting, onDownload }) {
    const { signal } = life;
    let page;
    let offered;
    let file;
    let serial = 0;
    signal.addEventListener('abort', () => session.close(), { once: true });
    function updateWaiting() {
        if (!signal.aborted) onWaiting(!page && !file);
    }

    async function list(request, location, operation) {
        let bytes;
        try {
            const result = await session.list(location, operation.signal);
            operation.signal.throwIfAborted();
            bytes = encoder.encode(JSON.stringify(result));
            if (bytes.length > maxPageBytes) throw failure('transfer');
            offered = { request, result };
        } catch {
            if (!operation.signal.aborted) send(channel, { type: 'failed', request });
            return;
        }
        // All fragments are queued in this turn. Ordered delivery makes the header
        // sufficient to identify them, even if the recipient cancels mid-page.
        send(channel, { type: 'page', request, bytes: bytes.length });
        for (let offset = 0; offset < bytes.length; offset += frameBytes) {
            channel.send(bytes.subarray(offset, offset + frameBytes));
        }
    }

    watch(channel, life, packet => {
        const { type, request, location, entry, ticket } = packet;
        if (type === 'cancel') {
            if (page?.request === request) page.abort(failure('cancelled'));
            if (offered?.request === request) offered = undefined;
            if (file?.request === request) file.abort(failure('cancelled'));
            return;
        }
        if (type === 'accepted') {
            if (offered?.request !== request || !session.confirm(offered.result)) throw failure('transfer');
            offered = undefined;
            return;
        }
        if (request <= serial) throw failure('transfer');
        serial = request;
        if (type === 'list') {
            if (typeof location !== 'string' || encoder.encode(location).length > maxLocationBytes)
                throw failure('transfer');
            page?.abort(failure('cancelled'));
            offered = undefined;
            const operation = linkedLife(signal);
            operation.request = request;
            page = operation;
            updateWaiting();
            list(request, location, operation).finally(() => {
                operation.abort();
                if (page === operation) page = undefined;
                updateWaiting();
            }).catch(() => life.abort(failure('route-lost')));
            return;
        }
        if (type !== 'file' || !Number.isSafeInteger(entry) || entry < 1 ||
            (ticket !== undefined && typeof ticket !== 'string')) throw failure('transfer');
        if (file && !file.signal.aborted) {
            send(channel, { type: 'failed', request });
            return;
        }
        const operation = linkedLife(signal);
        operation.request = request;
        file = operation;
        updateWaiting();
        const stream = pc.createDataChannel('file:' + request);
        const opened = deadline(operation, 30_000, 'route-lost');
        untilOpen(stream, operation.signal, opened);
        onDownload(stream, entry, ticket, operation.signal).catch(() => {
            if (!operation.signal.aborted) send(channel, { type: 'failed', request });
        }).finally(() => {
            stream.close();
            operation.abort();
            if (file === operation) file = undefined;
            updateWaiting();
        }).catch(() => life.abort(failure('route-lost')));
    });
    untilOpen(channel, signal, updateWaiting);
}

export function receiveFolderChannel(channel, { life, pc }) {
    const { signal } = life;
    let serial = 0;
    let page;
    let file;
    let incoming;

    function start(packet, caller) {
        return new Promise((resolve, reject) => {
            signal.throwIfAborted();
            caller?.throwIfAborted();
            const request = ++serial;
            const pending = { request, location: packet.location };
            const downloading = packet.type === 'file';
            const timer = downloading && setTimeout(() => cancel(failure('route-lost')), 30_000);
            function finish(result, error) {
                clearTimeout(timer);
                caller?.removeEventListener('abort', cancelled);
                signal.removeEventListener('abort', disconnected);
                if (downloading) file = undefined;
                else page = undefined;
                if (error) reject(error);
                else resolve(result);
            }
            function cancel(reason) {
                finish(undefined, reason);
                try { send(channel, { type: 'cancel', request }); }
                catch { life.abort(failure('route-lost')); }
            }
            const cancelled = () => cancel(caller.reason);
            const disconnected = () => finish(undefined, signal.reason);
            pending.finish = finish;
            pending.cancel = cancel;
            if (downloading) file = pending;
            else page = pending;
            signal.addEventListener('abort', disconnected, { once: true });
            caller?.addEventListener('abort', cancelled, { once: true });
            try { send(channel, { ...packet, request }); }
            catch { life.abort(failure('route-lost')); }
        });
    }

    let offered;
    pc.addEventListener('datachannel', ({ channel: stream }) => {
        if (!file || stream.label !== 'file:' + file.request || !stream.ordered ||
            stream.maxRetransmits !== null || stream.maxPacketLifeTime !== null) {
            stream.close();
            return;
        }
        file.finish(stream);
    }, { signal });
    watch(channel, life, packet => {
        if (incoming) {
            const { request, bytes, offset } = incoming;
            if (!(packet instanceof ArrayBuffer) ||
                packet.byteLength !== Math.min(frameBytes, bytes.length - offset)) throw failure('transfer');
            bytes.set(new Uint8Array(packet), offset);
            incoming.offset += packet.byteLength;
            if (incoming.offset === bytes.length) {
                incoming = undefined;
                if (page?.request !== request) return;
                const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                offered = { request, result: parsePage(text, page.location) };
                page.finish(offered.result);
            }
            return;
        }
        const { type, request, bytes } = packet;
        if (request > serial) throw failure('transfer');
        if (type === 'failed') {
            if (page?.request === request) page.finish(undefined, failure('transfer'));
            if (file?.request === request) file.finish(undefined, failure('transfer'));
            return;
        }
        if (type !== 'page' || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxPageBytes)
            throw failure('transfer');
        incoming = { request, bytes: new Uint8Array(bytes), offset: 0 };
    });
    return {
        list(location, caller) {
            if (typeof location !== 'string' || encoder.encode(location).length > maxLocationBytes)
                return Promise.reject(failure('transfer'));
            page?.cancel(failure('cancelled'));
            offered = undefined;
            return start({ type: 'list', location }, caller);
        },
        // Only a listing actually committed by the explorer replaces the sender's file handles.
        accept(result) {
            if (signal.aborted || !offered || offered.result !== result) return false;
            try {
                send(channel, { type: 'accepted', request: offered.request });
                offered = undefined;
                return true;
            } catch {
                life.abort(failure('route-lost'));
                return false;
            }
        },
        file(entry, ticket, caller) {
            if (file) return Promise.reject(failure('busy'));
            return start({ type: 'file', entry, ticket }, caller);
        }
    };
}
