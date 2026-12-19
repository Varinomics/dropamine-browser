import { maxThumbnailBytes, maxThumbnailEdge, rasterSize } from './folder-channel.js';
import { thumbnailCandidate } from './folder.js';
import { whileLive } from './rtc.js';

function dimensions(width, height) {
    if (!(width > 0 && height > 0 && width <= 32768 && height <= 32768 && width * height <= 64_000_000)) return null;
    return {width, height};
}

// Skip metadata segments to the first start-of-frame marker. Avoid decoding
// a huge photo just to find out its dimensions.
function jpegSize(view) {
    let offset = 2;
    while (offset + 7 <= view.byteLength) {
        if (view.getUint8(offset++) !== 0xff) return false;
        while (view.getUint8(offset) === 0xff) ++offset;
        const marker = view.getUint8(offset++);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
        }
        const length = view.getUint16(offset);
        if (length < 2 || marker === 0xda || marker === 0xd9) return false;
        offset += length;
    }
    return false;
}

// Check raster signatures independently of file names and OS MIME mappings.
// For formats without simple dimensions the browser supplies the decoded size.
function rasterHeader(bytes) {
    const size = rasterSize(bytes);
    if (size) return dimensions(size.width, size.height);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const prefix = String.fromCharCode(...bytes.subarray(0, 12));
    if (prefix.startsWith('\xff\xd8')) return jpegSize(view);
    if (/^GIF8[79]a/.test(prefix)) return dimensions(view.getUint16(6, true), view.getUint16(8, true));
    if (prefix.startsWith('BM')) {
        if (view.getUint32(14, true) === 12) return dimensions(view.getUint16(18, true), view.getUint16(20, true));
        return dimensions(view.getInt32(18, true), Math.abs(view.getInt32(22, true)));
    }
    if (/^(?:\0\0[\x01\x02]\0|II\x2a\0|MM\0\x2a|\xff\x0a|\0\0\0\x0cJXL )/.test(prefix) ||
        /^ftyp(?:avi[fs]|hei[cfms]|mif1|msf1)$/.test(prefix.slice(4))) return {};
    return null;
}

function previewCanvas(image, sourceWidth, sourceHeight, scalable) {
    if (!dimensions(sourceWidth, sourceHeight)) return null;
    const ratio = maxThumbnailEdge / Math.max(sourceWidth, sourceHeight);
    const scale = scalable ? ratio : Math.min(1, ratio);
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, width, height);
    return canvas;
}

async function rasterCanvas(file, data, signal) {
    const header = data ?? await file.slice(0, 512 * 1024).arrayBuffer();
    const size = rasterHeader(new Uint8Array(header, 0, Math.min(header.byteLength, 512 * 1024)));
    if (signal.aborted || !size) return null;

    // Only constrain one axis. EXIF orientation can swap the dimensions
    // after reading the header and a fixed width/height pair would stretch it.
    const {width, height} = size;
    let options;
    if (Math.min(width, height) > maxThumbnailEdge) {
        const axis = width >= height ? 'resizeWidth' : 'resizeHeight';
        options = {[axis]: maxThumbnailEdge, resizeQuality: 'high'};
    }
    // Keep native slices file-backed. The local MCP sender exposes checked
    // range reads, so only its decoder needs to materialize a large slice.
    let source = data ? new Blob([data]) : file.slice();
    if (!(source instanceof Blob)) {
        const bytes = await source.arrayBuffer();
        if (signal.aborted) return null;
        source = new Blob([bytes]);
    }
    const image = await createImageBitmap(source, options);
    try {
        if (signal.aborted) return null;
        if (!options) return previewCanvas(image, image.width, image.height, false);
        // Round the final size from the source aspect ratio only once.
        const rotated = (image.width < image.height) !== (width < height);
        return previewCanvas(image, rotated ? height : width, rotated ? width : height, false);
    } finally {
        image.close();
    }
}

// Inspect an inert XML document only to decline unsupported inputs. Never
// insert its nodes into the page or treat this check as an HTML sanitizer.
function standaloneSvg(text) {
    if (/<!(?:DOCTYPE|ENTITY)|<\?xml-stylesheet/i.test(text)) return false;
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const root = doc.documentElement;
    if (root?.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return false;
    const elements = doc.getElementsByTagName('*');
    if (elements.length > 8192) return false;
    for (const element of elements) {
        if (/^(?:parsererror|script|foreignObject)$/i.test(element.localName)) return false;
        for (const {localName, value} of element.attributes) {
            if (/^on/i.test(localName) || (localName === 'href' && !value.startsWith('#'))) return false;
        }
    }
    return true;
}

async function svgCanvas(data, signal) {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(data);
    if (signal.aborted || !standaloneSvg(text)) return null;
    // SVG image mode disables scripts and external resource loads. Let the
    // browser resolve the natural aspect ratio, including viewBox-only art.
    const image = new Image();
    const url = URL.createObjectURL(new Blob([text], {type: 'image/svg+xml;charset=utf-8'}));
    try {
        image.src = url;
        await whileLive(image.decode(), signal);
        if (signal.aborted) return null;
        return previewCanvas(image, image.naturalWidth, image.naturalHeight, true);
    } finally {
        image.removeAttribute('src');
        URL.revokeObjectURL(url);
    }
}

async function pdfCanvas(data, signal) {
    const {renderPdf} = await whileLive(import('./pdf-thumbnail.js'), signal);
    signal.throwIfAborted();
    return renderPdf(data, signal);
}

async function encode(canvas, signal) {
    if (!canvas || signal.aborted) return null;
    // Canvas falls back to PNG when WebP encoding is unavailable. Neither
    // encoding carries the source file's metadata or animation.
    const blob = await canvas.convertToBlob({type: 'image/webp', quality: 0.87});
    if (signal.aborted || blob.size > maxThumbnailBytes) return null;
    return new Uint8Array(await blob.arrayBuffer());
}

// Directory reads produce new File objects even for an unchanged image.
// Share encoded pixels across those reads only for identical source bytes:
// names, timestamps and sizes can all coincide across folders and edits.
const previews = new Map();
const known = new WeakMap();

function cached(key) {
    const bytes = previews.get(key);
    if (bytes) {
        previews.delete(key);
        previews.set(key, bytes);
    }
    return bytes;
}

async function render(file, signal) {
    const hit = cached(known.get(file));
    if (hit) return hit;
    const pdf = /\.pdf$/i.test(file.name);
    const svg = /\.svg$/i.test(file.name);
    if (pdf) {
        if (typeof OffscreenCanvas !== 'function' || typeof Worker !== 'function') return null;
        const header = await whileLive(file.slice(0, 5).text(), signal);
        if (signal.aborted || header !== '%PDF-') return null;
    }

    // Large rasters stay file-backed and get only exact-snapshot reuse.
    // Keep the decode slot through non-cancellable reads and digests.
    let data;
    let key = Symbol();
    if (file.size <= 16 * 1024 * 1024) {
        data = await file.arrayBuffer();
        signal.throwIfAborted();
        const digest = await crypto.subtle.digest('SHA-256', data);
        signal.throwIfAborted();
        const mode = pdf ? 'pdf' : svg ? 'svg' : 'image';
        key = mode + String.fromCharCode(...new Uint8Array(digest));
    }
    known.set(file, key);
    const previous = cached(key);
    if (previous) return previous;
    let canvas;
    if (pdf) canvas = await pdfCanvas(data, signal);
    else if (svg) canvas = await svgCanvas(data, signal);
    else canvas = await rasterCanvas(file, data, signal);
    const bytes = await encode(canvas, signal);
    if (!bytes || signal.aborted) return null;
    if (previews.size === 64) previews.delete(previews.keys().next().value);
    previews.set(key, bytes);
    return bytes;
}

// Share one decode slot across all peers. A native decode cannot be aborted.
// Keep its slot until it settles, even if the caller has already moved on.
const jobs = [];

async function drain() {
    while (jobs.length) {
        const job = jobs[0];
        const result = await render(job.file, job.signal).catch(() => null);
        job.signal.removeEventListener('abort', job.cancel);
        jobs.shift();
        job.resolve(result);
    }
}

export function createThumbnail(file, signal) {
    // Only the running job survives cancellation. It still owns the decoder
    // but no longer counts toward the four viewers' two requests each.
    const live = jobs[0]?.signal.aborted ? jobs.length - 1 : jobs.length;
    if (signal.aborted || live >= 8 || !thumbnailCandidate(file?.name, file?.size)) {
        return Promise.resolve(null);
    }
    return new Promise(resolve => {
        const job = {file, signal, resolve, cancel() {
            const index = jobs.indexOf(job);
            if (index > 0) jobs.splice(index, 1);
            resolve(null);
        }};
        jobs.push(job);
        signal.addEventListener('abort', job.cancel, {once: true});
        if (jobs.length === 1) drain();
    });
}
