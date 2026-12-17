import { maxThumbnailBytes, maxThumbnailEdge, rasterSize } from './folder-channel.js';
import { thumbnailCandidate } from './folder.js';
import { whileLive } from './rtc.js';

function fits(width, height) {
    return width > 0 && height > 0 && width <= 32768 && height <= 32768 && width * height <= 64_000_000;
}

// Skip metadata segments to the first start-of-frame marker. Avoid decoding
// a huge photo just to find out its dimensions.
function jpegFits(view) {
    let offset = 2;
    while (offset + 7 <= view.byteLength) {
        if (view.getUint8(offset++) !== 0xff) return false;
        while (view.getUint8(offset) === 0xff) ++offset;
        const marker = view.getUint8(offset++);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return fits(view.getUint16(offset + 5), view.getUint16(offset + 3));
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
    if (size) return fits(size.width, size.height);
    const view = new DataView(bytes.buffer);
    const prefix = String.fromCharCode(...bytes.subarray(0, 12));
    if (prefix.startsWith('\xff\xd8')) return jpegFits(view);
    if (/^GIF8[79]a/.test(prefix)) return fits(view.getUint16(6, true), view.getUint16(8, true));
    if (prefix.startsWith('BM')) {
        if (view.getUint32(14, true) === 12) return fits(view.getUint16(18, true), view.getUint16(20, true));
        return fits(view.getInt32(18, true), Math.abs(view.getInt32(22, true)));
    }
    return /^(?:\0\0[\x01\x02]\0|II\x2a\0|MM\0\x2a|\xff\x0a|\0\0\0\x0cJXL )/.test(prefix) ||
        /^ftyp(?:avi[fs]|hei[cfms]|mif1|msf1)$/.test(prefix.slice(4));
}

function previewCanvas(image, sourceWidth, sourceHeight, scalable) {
    if (!fits(sourceWidth, sourceHeight)) return null;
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

async function rasterCanvas(file, signal) {
    const header = await file.slice(0, 512 * 1024).arrayBuffer();
    if (signal.aborted || !rasterHeader(new Uint8Array(header))) return null;

    // Drop any supplied MIME type. Decode the first frame directly from the
    // accepted File snapshot, without a document, object URL or external fetch.
    const image = await createImageBitmap(file.slice());
    try {
        if (signal.aborted) return null;
        return previewCanvas(image, image.width, image.height, false);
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

async function svgCanvas(file, signal) {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(await file.arrayBuffer());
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

async function pdfCanvas(file, signal) {
    // Load the PDF renderer only for an actual request with a PDF signature.
    // Scrolling can cancel the request during either disk or network access.
    if (typeof OffscreenCanvas !== 'function' || typeof Worker !== 'function') return null;
    const header = await whileLive(file.slice(0, 5).text(), signal);
    if (signal.aborted || header !== '%PDF-') return null;
    const {renderPdf} = await whileLive(import('./pdf-thumbnail.js'), signal);
    signal.throwIfAborted();
    return renderPdf(file, signal);
}

async function render(file, signal) {
    let canvas;
    if (/\.pdf$/i.test(file.name)) canvas = await pdfCanvas(file, signal);
    else if (/\.svg$/i.test(file.name)) canvas = await svgCanvas(file, signal);
    else canvas = await rasterCanvas(file, signal);
    if (!canvas || signal.aborted) return null;
    // Canvas falls back to PNG when WebP encoding is unavailable. Neither
    // encoding carries the source file's metadata or animation.
    const blob = await canvas.convertToBlob({type: 'image/webp', quality: 0.87});
    if (signal.aborted || blob.size > maxThumbnailBytes) return null;
    return new Uint8Array(await blob.arrayBuffer());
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
