import { displayName, nameKey, validModified } from './folder.js';
import { linkedLife, whileLive } from './rtc.js';
import { maxTickets } from './transfer.js';
import zip from './zip-native.js';

const chunkSize = 64 * 1024;
// zip.js limits simultaneous entries even without workers. Give every ticket
// a slot so a paused download cannot block another guest on a low-core device.
zip.configure({useWebWorkers: false, maxWorkers: maxTickets, useCompressionStream: true, chunkSize});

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

function precompressed(name) {
    return /\.(?:a?png|jpe?g|jfif|gif|webp|avifs?|heic|heif|jxl)$/i.test(name) ||
        /\.(?:aac|flac|m4a|mp3|ogg|opus|m4v|mkv|mov|mp4|mpe?g|webm)$/i.test(name) ||
        /\.(?:7z|bz2|gz|rar|tgz|xz|zip|zst|docx|pptx|xlsx|pdf|woff2?)$/i.test(name);
}

async function shouldStore(prefix, signal) {
    try {
        const sample = new Blob([prefix]).stream().pipeThrough(new CompressionStream('deflate'));
        const compressed = await whileLive(new Response(sample).arrayBuffer(), signal);
        // A small header alone can shrink. Require more than 2% savings.
        return compressed.byteLength >= prefix.length * 0.98;
    } catch {
        signal.throwIfAborted();
        return false; // zip.js also supports Deflate without a native stream.
    }
}

async function fileReader(file, name, signal) {
    // Keep no file stream open across route loss. A known input size lets
    // zip.js select ZIP64 before it emits this file's local header.
    const reader = new zip.Reader();
    reader.size = file.size;
    let prefix;
    reader.readUint8Array = async (offset, length) => {
        signal.throwIfAborted();
        if (prefix && offset === 0 && length === prefix.length) {
            const bytes = prefix;
            prefix = null;
            return bytes;
        }
        const block = file.slice(offset, offset + length);
        const bytes = await whileLive(block.arrayBuffer(), signal);
        if (bytes.byteLength !== length) throw new Error('The selected file changed.');
        return new Uint8Array(bytes);
    };

    // ZIP fixes each method in the local header. For larger unknown inputs,
    // try one chunk before emitting it, then reuse the bytes in the reader.
    let store = precompressed(name);
    if (!store && reader.size >= 4 * chunkSize && typeof CompressionStream === 'function') {
        prefix = await reader.readUint8Array(0, chunkSize);
        store = await shouldStore(prefix, signal);
    }
    return {reader, level: store ? 0 : undefined};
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

            const {reader, level} = directory ? {} : await fileReader(file, name, signal);
            const modified = file?.lastModified;
            const lastModDate = validModified(modified) ? new Date(modified) : new Date(1980, 0, 1);
            await writer.add(name, reader, {directory, lastModDate, dataDescriptor: !directory, level});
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
