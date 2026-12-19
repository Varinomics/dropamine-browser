import { thumbnailCandidate } from "./folder.js";

const maxRequests = 2;
const maxCached = 48;

// Each accepted listing owns its file IDs. Only visible tiles hold canvases
// in the DOM. Keep a small number of recent ones for scrolling and sorting.
export function createThumbnailView(requestThumbnail, signal) {
    const cache = new Map();
    const unavailable = new Set();
    const tiles = new Map();
    const waiting = new Set();
    let page, observer;
    let active = 0;

    function hide(tile) {
        waiting.delete(tile);
        tile.job?.abort();
        tile.job = null;
        const canvas = tile.icon.firstElementChild;
        if (!canvas) return;
        canvas.remove();
        cache.set(tile.id, canvas);
        if (cache.size > maxCached) {
            const oldest = cache.keys().next().value;
            cache.get(oldest).width = 0;
            cache.delete(oldest);
        }
    }

    async function load(tile) {
        const job = new AbortController();
        tile.job = job;
        ++active;
        let image, bitmap;
        try {
            image = await requestThumbnail(page, tile.id, job.signal);
            if (!image || job.signal.aborted) return;
            bitmap = await createImageBitmap(image);
            if (job.signal.aborted) return;
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvas.getContext("2d").drawImage(bitmap, 0, 0);
            tile.icon.append(canvas);
        } catch {
            // A missing, unsupported or undecodable preview keeps the file icon.
        } finally {
            // A declined or undecodable preview stays an icon for this listing.
            // Cancellation and transport errors leave it eligible on return.
            if (!job.signal.aborted && image !== undefined && !bitmap) unavailable.add(tile.id);
            bitmap?.close();
            if (tile.job === job) tile.job = null;
            --active;
            pump();
        }
    }

    function pump() {
        // A cancelled decode still occupies a slot until its bitmap is closed.
        while (active < maxRequests && waiting.size) {
            const tile = waiting.values().next().value;
            waiting.delete(tile);
            void load(tile);
        }
    }

    function visibility(entries, source) {
        if (source !== observer) return;
        for (const {target, isIntersecting} of entries) {
            const tile = tiles.get(target);
            if (!isIntersecting) {
                hide(tile);
            } else if (cache.has(tile.id)) {
                target.append(cache.get(tile.id));
                cache.delete(tile.id);
            } else if (!unavailable.has(tile.id) && !tile.job && !target.firstElementChild) {
                waiting.add(tile);
            }
        }
        pump();
    }

    function stop() {
        observer?.disconnect();
        observer = null;
        for (const tile of tiles.values()) hide(tile);
        tiles.clear();
    }

    function reset(listing) {
        stop();
        if (page !== listing) {
            for (const canvas of cache.values()) canvas.width = 0;
            cache.clear();
            unavailable.clear();
            page = listing;
        }
    }

    function show(listing, rows, items, size) {
        reset(listing);
        if (signal.aborted || page.thumbnails !== 1 || size < 96 ||
            typeof IntersectionObserver !== "function" || typeof createImageBitmap !== "function") return;
        observer = new IntersectionObserver(visibility);
        rows.forEach((entry, index) => {
            if (entry.directory || !thumbnailCandidate(entry.name, entry.size)) return;
            const icon = items.children[index].firstElementChild;
            tiles.set(icon, {id: entry.id, icon});
            observer.observe(icon);
        });
    }

    signal.addEventListener("abort", () => reset(null), {once: true});
    return { show, stop };
}
