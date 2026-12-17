import {
    AnnotationMode, GlobalWorkerOptions, PDFWorker, VerbosityLevel, getDocument, version
} from '/vendor/pdfjs/6.5.438/pdf.js';
import { maxThumbnailEdge } from './folder-channel.js';
import { whileLive } from './rtc.js';

const assets = '/vendor/pdfjs/' + version + '/';
GlobalWorkerOptions.workerSrc = assets + 'pdf-worker.js';
const verbosity = VerbosityLevel.ERRORS;
let worker;

// The thumbnail queue runs one job at a time. Owning the worker here lets
// each document release its own resources without restarting the parser.
export async function renderPdf(file, signal) {
    signal.throwIfAborted();
    worker ??= new PDFWorker({verbosity});
    try {
        await whileLive(worker.promise, signal);
    } catch (error) {
        if (!signal.aborted) {
            worker.destroy();
            worker = undefined;
        }
        throw error;
    }
    // PDF.js can fall back to parsing on the main thread if worker startup
    // fails. Keep the sender responsive instead.
    if (!(worker.port instanceof Worker)) return null;
    // File.arrayBuffer cannot be interrupted. Keep its slot until the read
    // settles so rapid scrolling cannot accumulate large pending reads.
    const data = await file.arrayBuffer();
    signal.throwIfAborted();
    const loading = getDocument({
        data, worker, verbosity,
        // PDF.js uses this directory to import its JavaScript decoders
        // on demand for CCITT, JBIG2 and JPEG 2000, even with WASM disabled.
        useWasm: false, wasmUrl: assets, useWorkerFetch: false, enableXfa: false,
        disableFontFace: true, useSystemFonts: false, stopAtErrors: true,
        maxImageSize: 16_000_000, canvasMaxAreaInBytes: 16 * 1024 * 1024
    });
    try {
        const pdf  = await whileLive(loading.promise, signal);
        const page = await whileLive(pdf.getPage(1), signal);
        const size  = page.getViewport({scale: 1});
        const scale = maxThumbnailEdge / Math.max(size.width, size.height);
        if (!Number.isFinite(scale) || scale <= 0) return null;
        const viewport = page.getViewport({scale});
        const width  = Math.round(viewport.width);
        const height = Math.round(viewport.height);
        if (!(width > 0 && width <= maxThumbnailEdge && height > 0 && height <= maxThumbnailEdge)) return null;

        const canvas = new OffscreenCanvas(width, height);
        // Display rendering waits on animation frames, which pause when
        // the sender backgrounds the sharing tab.
        const task = page.render({canvas, viewport, intent: 'print', annotationMode: AnnotationMode.DISABLE});
        await whileLive(task.promise, signal);
        return canvas;
    } finally {
        // Destroy also cancels in-progress rendering. A stalled worker must
        // not block the rest of the sender's thumbnail queue.
        try {
            await whileLive(loading.destroy(), AbortSignal.timeout(2000));
        } catch (error) {
            worker.destroy();
            worker = undefined;
            throw error;
        }
    }
}
