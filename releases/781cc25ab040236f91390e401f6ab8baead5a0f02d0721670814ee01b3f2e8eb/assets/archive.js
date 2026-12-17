import { displayName, nameKey, validModified } from './folder.js';
import { linkedLife, whileLive } from './rtc.js';
import { maxTickets } from './transfer.js';
import zip from './zip-native.js';

// zip.js limits simultaneous entries even without workers. Give every ticket
// a slot so a paused download cannot block another guest on a low-core device.
zip.configure({useWebWorkers: false, maxWorkers: maxTickets, useCompressionStream: true, chunkSize: 64 * 1024});

const encoder = new TextEncoder();
const device = /^(?:aux|con|conin\$|conout\$|nul|prn|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
const unsafe = /[:/\\\0\ud800-\udfff]|[. ]$/u;
// Paused transfers keep their central directories. Share the budget across all
// guests of this sender so reconnect tickets cannot each claim the full amount.
let directoryBudget = 16 * 1024 * 1024;

function memberPath(parts, names) {
    // Keep every path relative and unambiguous on both Windows and POSIX.
    for (const part of parts) {
        if (typeof part !== 'string' || !part || unsafe.test(part) || device.test(part)) {
            throw new Error('Unsafe ZIP entry.');
        }
    }
    const path = parts.map(displayName).join('/');
    // Check the extraction alias without changing the displayed member name.
    const key = nameKey(path);
    if (!path || names.has(key)) throw new Error('Ambiguous ZIP entry.');
    names.add(key);
    return path;
}

function fileReader(file, signal) {
    // Keep no file stream open across route loss. A known input size lets
    // zip.js select ZIP64 before it emits this file's local header.
    const reader = new zip.Reader();
    reader.size = file.size;
    reader.readUint8Array = async (offset, length) => {
        signal.throwIfAborted();
        const block = file.slice(offset, offset + length);
        const bytes = await whileLive(block.arrayBuffer(), signal);
        if (bytes.byteLength !== length) throw new Error('The selected file changed.');
        return new Uint8Array(bytes);
    };
    return reader;
}

async function writeArchive(entries, writable, signal) {
    let reserved = 0;
    const names = new Set();
    const writer = new zip.ZipWriter(writable, {bufferedWrite: false, dataDescriptorSignature: true, signal});
    try {
        for await (const {parts, file} of entries) {
            signal.throwIfAborted();
            const directory = file === null;
            const name = memberPath(parts, names) + (directory ? '/' : '');
            const length = encoder.encode(name).length;
            const cost = length + 192; // Reserve space for fixed fields, ZIP64 and dates.
            if (length > 65535 || cost > directoryBudget) throw new Error('ZIP directory is too large.');
            directoryBudget -= cost;
            reserved += cost;

            const source = directory ? undefined : fileReader(file, signal);
            const modified = file?.lastModified;
            const lastModDate = validModified(modified) ? new Date(modified) : new Date(1980, 0, 1);
            await writer.add(name, source, {directory, lastModDate, dataDescriptor: !directory});
        }
        signal.throwIfAborted();
        if (!names.size) throw new Error('No ZIP entries.');
        await writer.close();
    } finally {
        directoryBudget += reserved;
    }
}

// The transfer ticket owns this iterator across reconnects. A paused reader
// applies backpressure to the compressor, including when a route disappears.
export async function* archiveChunks(entries, signal) {
    signal.throwIfAborted();
    const life = linkedLife(signal);
    const stream = new TransformStream();
    const reader = stream.readable.getReader();
    // Aborting a codec alone cannot release a write waiting for a reader.
    life.signal.addEventListener('abort', () => reader.cancel(life.signal.reason).catch(() => {}), {once: true});
    const writing = writeArchive(entries, stream.writable, life.signal).catch(error => life.abort(error));
    try {
        for (;;) {
            life.signal.throwIfAborted();
            const {value, done} = await reader.read();
            life.signal.throwIfAborted();
            if (done) break;
            if (value.length) yield value;
        }
        await writing;
        life.signal.throwIfAborted();
    } finally {
        life.abort();
    }
}
