import { maxLocationBytes, maxPageBytes, parseFolders, parsePage, thumbnailCandidate, validSharedAt } from './folder.js';
import { deadline, failure, linkedLife, untilOpen, whileLive } from './rtc.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const archiveVersion = 1;
const foldersVersion = 1;
const thumbnailVersion = 1;
const maxThumbnails = 2;
const thumbnailTimeout = 15_000;
export const maxThumbnailEdge  = 192;
export const maxThumbnailBytes = 160 * 1024;
const maxBranches = 4;
const maxFolders = 100_000;
const maxBranchBytes = 16 * 1024 * 1024;
const frameBytes = 16 * 1024;
const maxControlBytes = 2 * maxLocationBytes + 512; // Includes JSON quoting of an opaque location.

function validLocation(location) {
    return typeof location === 'string' && encoder.encode(location).length <= maxLocationBytes;
}

// Read the canvas dimensions before handing either a source or a remote
// preview to the browser's image decoder. A prefix of the file is sufficient.
export function rasterSize(bytes) {
    if (bytes.length < 24) return null;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const tag = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
        data.getUint32(8) === 13 && tag(12) === 'IHDR')
    {
        return {type: 'image/png', width: data.getUint32(16), height: data.getUint32(20)};
    }
    if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null;
    const type  = 'image/webp';
    const chunk = tag(12);
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
        const bits = data.getUint32(21, true);
        return {type, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1};
    }
    if (bytes.length < 30) return null;
    if (chunk === 'VP8X') {
        const size = i => data.getUint16(i, true) + (bytes[i + 2] << 16) + 1;
        return {type, width: size(24), height: size(27)};
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
        return {type, width: data.getUint16(26, true) & 0x3fff, height: data.getUint16(28, true) & 0x3fff};
    }
    return null;
}

function thumbnailType(bytes) {
    if (!bytes || bytes.length > maxThumbnailBytes) return null;
    const size = rasterSize(bytes);
    if (!size || !size.width || !size.height || size.width > maxThumbnailEdge || size.height > maxThumbnailEdge)
        return null;
    return size.type;
}

function send(channel, packet) {
    // At most one reply per branch plus the main listing can be in flight.
    if (channel.readyState !== 'open' || channel.bufferedAmount > (maxBranches + 2) * maxPageBytes)
        throw failure('route-lost');
    channel.send(JSON.stringify(packet));
}

function encodePage(result) {
    const bytes = encoder.encode(JSON.stringify(result));
    if (bytes.length > maxPageBytes) throw failure('transfer');
    return bytes;
}

// Queue all fragments in this turn. Ordered delivery makes the header
// sufficient to identify them, even if the recipient cancels mid-page.
function sendPage(channel, header, bytes) {
    send(channel, { ...header, bytes: bytes.length });
    for (let offset = 0; offset < bytes.length; offset += frameBytes) {
        channel.send(bytes.subarray(offset, offset + frameBytes));
    }
}

// A quiet folder can stay open indefinitely. Probe over the same encrypted route
// so that a suspended or vanished host cannot strand the last listing on screen.
function watch(channel, life, fromHost, receive) {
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
            if (fromHost && packet.type === 'idle' && Object.keys(packet).length === 1)
                return life.abort(failure('idle'));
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
export function hostFolderChannel(channel, {
    life, pc, session, onWaiting, onDownload, onArchive, onThumbnail, sharedAt
}) {
    const { signal } = life;
    const timestamp = validSharedAt(sharedAt) ? sharedAt : undefined;
    const branches = new Map();
    const thumbnails = new Map();
    let page;
    let offered;
    let accepted;
    let rootWatch;
    let file;
    let serial = 0;
    signal.addEventListener('abort', () => session.close(), { once: true });
    // A notification never replaces the accepted page. The recipient chooses
    // when it is safe to refresh and confirm a new set of download targets.
    session.onRootChange(count => {
        if (!rootWatch) return;
        try { send(channel, { type: 'changed', request: rootWatch, count }); }
        catch { life.abort(failure('route-lost')); }
    });
    function updateWaiting() {
        if (!signal.aborted) onWaiting(!page && !file && !branches.size && !thumbnails.size);
    }

    async function list(request, location, operation) {
        let bytes;
        try {
            const result = await session.list(location, operation.signal);
            operation.signal.throwIfAborted();
            bytes = encodePage({ ...result, sharedAt: timestamp });
            offered = { request, result };
        } catch {
            if (!operation.signal.aborted) send(channel, { type: 'failed', request });
            return;
        }
        sendPage(channel, {
            type: 'page', request, archive: onArchive && archiveVersion, folders: session.folders && foldersVersion,
            thumbnails: onThumbnail && thumbnailVersion
        }, bytes);
    }

    async function preview(request, source) {
        const operation = linkedLife(signal);
        thumbnails.set(request, operation);
        operation.signal.addEventListener('abort', () => {
            thumbnails.delete(request);
            updateWaiting();
        }, { once: true });
        updateWaiting();
        deadline(operation, thumbnailTimeout, 'transfer');
        try {
            const bytes = await onThumbnail(source, operation.signal);
            operation.signal.throwIfAborted();
            if (!thumbnailType(bytes) || channel.bufferedAmount > maxPageBytes) throw failure('transfer');
            sendPage(channel, { type: 'thumbnail', request }, bytes);
        } catch {
            if (!operation.signal.aborted || operation.signal.reason?.code === 'transfer')
                send(channel, { type: 'failed', request });
        } finally {
            operation.abort();
        }
    }

    // Each branch owns its iterator. Acknowledging a chunk allows one more
    // read, without replacing the main listing or any accepted file handles.
    async function listFolders({ request, location, firstOnly, showHidden }) {
        const operation = linkedLife(signal);
        branches.set(request, operation);
        operation.signal.addEventListener('abort', () => {
            branches.delete(request);
            updateWaiting();
        }, { once: true });
        updateWaiting();
        try {
            const pages = session.folders(location, operation.signal, firstOnly, showHidden);
            for await (const result of pages) {
                operation.signal.throwIfAborted();
                sendPage(channel, { type: 'folders', request }, encodePage(result));
                if (!result.hasNext) return;
                const clear = deadline(operation, 90_000, 'transfer');
                await whileLive(new Promise(resolve => { operation.more = resolve; }), operation.signal);
                clear();
            }
            throw failure('transfer');
        } catch {
            if (!operation.signal.aborted || operation.signal.reason?.code === 'transfer')
                send(channel, { type: 'failed', request });
        } finally {
            operation.abort();
        }
    }

    watch(channel, life, false, packet => {
        const { type, request, location, entry, ticket } = packet;
        if (type === 'cancel') {
            branches.get(request)?.abort(failure('cancelled'));
            thumbnails.get(request)?.abort(failure('cancelled'));
            if (page?.request === request) page.abort(failure('cancelled'));
            if (offered?.request === request) offered = undefined;
            if (file?.request === request) file.abort(failure('cancelled'));
            return;
        }
        if (type === 'more') {
            const operation = branches.get(request);
            // Acknowledgements already in flight can cross a branch timeout.
            if (!operation && request <= serial && page?.request !== request && file?.request !== request) return;
            if (!operation?.more) throw failure('transfer');
            operation.more();
            operation.more = undefined;
            return;
        }
        if (type === 'accepted') {
            if (offered?.request !== request || !session.confirm(offered.result)) throw failure('transfer');
            for (const preview of thumbnails.values()) preview.abort(failure('cancelled'));
            accepted = request;
            offered = undefined;
            return;
        }
        if (request <= serial) throw failure('transfer');
        serial = request;
        if (type === 'thumbnail') {
            // Only a pinned file on this peer's accepted page can be previewed.
            if (!onThumbnail || !accepted || packet.page !== accepted || thumbnails.size >= maxThumbnails ||
                !Number.isSafeInteger(entry) || entry < 1 || Object.keys(packet).length !== 4)
            {
                return send(channel, { type: 'failed', request });
            }
            const source = session.getFile(entry);
            if (!source || !thumbnailCandidate(source.name, source.size))
                return send(channel, { type: 'failed', request });
            preview(request, source).catch(() => life.abort(failure('route-lost')));
            return;
        }
        if (type === 'folders') {
            if (!session.folders || !validLocation(location) || typeof packet.firstOnly !== 'boolean' ||
                typeof packet.showHidden !== 'boolean') throw failure('transfer');
            if (branches.size >= maxBranches) return send(channel, { type: 'failed', request });
            listFolders(packet).catch(() => life.abort(failure('route-lost')));
            return;
        }
        if (type === 'list') {
            if (!validLocation(location)) throw failure('transfer');
            rootWatch = packet.watchRoot === true ? request : undefined;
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
        if (ticket !== undefined && typeof ticket !== 'string') throw failure('transfer');
        let target = entry;
        if (type === 'archive') {
            if (!onArchive || entry !== undefined || location !== undefined) throw failure('transfer');
            if (ticket === undefined) {
                if (!accepted || packet.page !== accepted) throw failure('transfer');
                target = session.archive(packet.indices);
            } else {
                // Rejoining must continue the ticket's producer, never reopen a selection.
                if (packet.page !== undefined || packet.indices !== undefined) throw failure('transfer');
                target = null;
            }
        } else if (type !== 'file' || !Number.isSafeInteger(entry) || entry < 1) {
            throw failure('transfer');
        }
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
        const download = type === 'archive' ? onArchive : onDownload;
        download(stream, target, ticket, operation.signal).catch(() => {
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

export function receiveFolderChannel(channel, { life, pc, onRootChange }) {
    const { signal } = life;
    const branches = new Map();
    const thumbnails = new Map();
    let supportsFolders = false;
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
            const branch = packet.type === 'folders';
            const preview = packet.type === 'thumbnail';
            const downloading = packet.type === 'file' || packet.type === 'archive';
            const timer = (preview || downloading) &&
                setTimeout(() => cancel(failure('route-lost')), preview ? thumbnailTimeout : 30_000);
            function finish(result, error) {
                clearTimeout(timer);
                caller?.removeEventListener('abort', cancelled);
                signal.removeEventListener('abort', disconnected);
                if (branch) branches.delete(request);
                else if (preview) {
                    thumbnails.delete(request);
                    if (incoming?.request === request) incoming.bytes = null;
                }
                else if (downloading) file = undefined;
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
            if (branch) {
                Object.assign(pending, { names: new Set(), entries: [], bytes: 0, firstOnly: packet.firstOnly });
                branches.set(request, pending);
            } else if (preview) thumbnails.set(request, pending);
            else if (downloading) file = pending;
            else page = pending;
            signal.addEventListener('abort', disconnected, { once: true });
            caller?.addEventListener('abort', cancelled, { once: true });
            try { send(channel, { ...packet, request }); }
            catch { life.abort(failure('route-lost')); }
        });
    }

    function receiveFolders(branch, bytes) {
        try {
            const { folders, hasNext } = parseFolders(decoder.decode(bytes), branch.location, branch.firstOnly);
            if (folders === null) return branch.finish(null);
            for (const entry of folders) {
                branch.bytes += encoder.encode(entry.name).length + encoder.encode(entry.location).length;
                if (branch.names.has(entry.name) || branch.entries.length >= maxFolders || branch.bytes > maxBranchBytes)
                    throw failure('transfer');
                branch.names.add(entry.name);
                branch.entries.push(entry);
            }
            if (hasNext) send(channel, { type: 'more', request: branch.request });
            else branch.finish(branch.entries);
        } catch {
            branch.cancel(failure('transfer'));
        }
    }

    let offered;
    let accepted;
    pc.addEventListener('datachannel', ({ channel: stream }) => {
        if (!file || stream.label !== 'file:' + file.request || !stream.ordered ||
            stream.maxRetransmits !== null || stream.maxPacketLifeTime !== null) {
            stream.close();
            return;
        }
        file.finish(stream);
    }, { signal });
    watch(channel, life, true, packet => {
        // All fragments are queued together. A new header always starts a
        // fresh response, even after a truncated or cancelled preview.
        if (incoming?.type === 'thumbnail' && !(packet instanceof ArrayBuffer)) {
            thumbnails.get(incoming.request)?.finish(null);
            incoming = undefined;
        }
        if (incoming) {
            const { type, request, bytes, offset, archive, folders, previews } = incoming;
            const preview = thumbnails.get(request);
            if (type === 'thumbnail' && !preview) return;
            if (!(packet instanceof ArrayBuffer) ||
                packet.byteLength !== Math.min(frameBytes, bytes.length - offset))
            {
                if (preview) return preview.finish(null);
                throw failure('transfer');
            }
            bytes.set(new Uint8Array(packet), offset);
            incoming.offset += packet.byteLength;
            if (incoming.offset === bytes.length) {
                if (preview) {
                    const mime = thumbnailType(bytes);
                    return preview.finish(mime ? new Blob([bytes], {type: mime}) : null);
                }
                incoming = undefined;
                const branch = branches.get(request);
                if (branch) {
                    if (type !== 'folders') return branch.cancel(failure('transfer'));
                    receiveFolders(branch, bytes);
                    return;
                }
                if (file?.request === request) return file.cancel(failure('transfer'));
                if (page?.request !== request) return;
                if (type !== 'page') return page.cancel(failure('transfer'));
                const result = parsePage(decoder.decode(bytes), page.location);
                supportsFolders = folders === foldersVersion;
                if (supportsFolders) result.folders = foldersVersion;
                offered = { request, result, selection: { request } };
                if (previews === thumbnailVersion) {
                    result.thumbnails = thumbnailVersion;
                    const files = result.entries.filter(entry => Number.isSafeInteger(entry.id));
                    offered.selection.files = new Set(files.map(entry => entry.id));
                }
                if (archive === archiveVersion) {
                    // Sorting and filtering can reorder these rows. Capture the original
                    // wire positions before passing the page to the explorer.
                    result.archive = archive;
                    offered.selection.indices = new Map(result.entries.map((entry, i) => [entry.id, i]));
                }
                page.finish(result);
            }
            return;
        }
        const { type, request, bytes } = packet;
        if (request > serial) throw failure('transfer');
        if (type === 'changed' && onRootChange) {
            if (!Number.isSafeInteger(packet.count) || packet.count < 1) throw failure('transfer');
            onRootChange(packet.count);
            return;
        }
        if (type === 'failed') {
            thumbnails.get(request)?.finish(null);
            branches.get(request)?.finish(undefined, failure('transfer'));
            if (page?.request === request) page.finish(undefined, failure('transfer'));
            if (file?.request === request) file.finish(undefined, failure('transfer'));
            return;
        }
        if (type === 'thumbnail' || thumbnails.has(request)) {
            if (type !== 'thumbnail' || !Number.isSafeInteger(bytes) || bytes < 24 || bytes > maxThumbnailBytes)
                thumbnails.get(request)?.finish(null);
            // Discard the rest of an unwanted response without allocating its body.
            incoming = { type: 'thumbnail', request, offset: 0,
                bytes: thumbnails.has(request) ? new Uint8Array(bytes) : null };
            return;
        }
        if ((type !== 'page' && type !== 'folders') || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxPageBytes)
            throw failure('transfer');
        incoming = { type, request, bytes: new Uint8Array(bytes), offset: 0,
            archive: packet.archive, folders: packet.folders, previews: packet.thumbnails };
    });
    return {
        list(location, caller) {
            if (!validLocation(location)) return Promise.reject(failure('transfer'));
            page?.cancel(failure('cancelled'));
            offered = undefined;
            return start({ type: 'list', location, watchRoot: onRootChange ? true : undefined }, caller);
        },
        folders(location, caller, firstOnly = false, showHidden = true) {
            if (!supportsFolders || !validLocation(location) || typeof firstOnly !== 'boolean' ||
                typeof showHidden !== 'boolean') return Promise.reject(failure('transfer'));
            if (branches.size >= maxBranches) return Promise.reject(failure('busy'));
            return start({ type: 'folders', location, firstOnly, showHidden }, caller);
        },
        // Only a listing actually committed by the explorer replaces the sender's file handles.
        accept(result) {
            if (signal.aborted || !offered || offered.result !== result) return false;
            try {
                send(channel, { type: 'accepted', request: offered.request });
                for (const preview of thumbnails.values()) preview.finish(null);
                accepted = offered.selection;
                offered = undefined;
                return true;
            } catch {
                life.abort(failure('route-lost'));
                return false;
            }
        },
        async thumbnail(entry, caller) {
            if (!accepted?.files?.has(entry) || thumbnails.size >= maxThumbnails) return null;
            return start({ type: 'thumbnail', page: accepted.request, entry }, caller);
        },
        file(entry, ticket, caller) {
            if (file) return Promise.reject(failure('busy'));
            return start({ type: 'file', entry, ticket }, caller);
        },
        async archive(ids, ticket, caller) {
            if (file) throw failure('busy');
            if (ticket !== undefined) return start({ type: 'archive', ticket }, caller);
            if (!accepted?.indices || !Array.isArray(ids) || !ids.length || ids.length > accepted.indices.size ||
                new Set(ids).size !== ids.length || (ids.length === 1 && typeof ids[0] !== 'string')) {
                throw failure('transfer');
            }
            const indices = ids.map(id => accepted.indices.get(id));
            if (indices.includes(undefined)) throw failure('transfer');
            return start({ type: 'archive', page: accepted.request, indices }, caller);
        }
    };
}
