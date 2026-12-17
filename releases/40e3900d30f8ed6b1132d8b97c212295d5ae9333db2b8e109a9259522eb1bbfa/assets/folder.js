import { linkedLife, whileLive } from './rtc.js';

export const pageSize         = 256;
export const maxPageBytes     = 2 * 1024 * 1024;
export const maxLocationBytes = 12 * 1024;
const recentPages = 4;
const encoder = new TextEncoder();

function validName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 1024 &&
        name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

function checkName(name) {
    if (!validName(name)) throw new Error('Invalid folder entry name.');
    return name;
}

// A location contains only names relative to the selected root. A file is
// addressed exclusively by its advertised ID, never by a supplied filename.
function pageLocation(path, number) {
    return JSON.stringify([number, ...path]);
}

export const rootLocation = pageLocation([], 1);

function readLocation(location) {
    if (typeof location !== 'string' || location.length > maxLocationBytes ||
        encoder.encode(location).length > maxLocationBytes) {
        throw new Error('Invalid folder location.');
    }
    const parts = JSON.parse(location);
    if (!Array.isArray(parts)) throw new Error('Invalid folder location.');
    const [number, ...path] = parts;
    if (!Number.isSafeInteger(number) || number < 1 || path.length > 64 || pageLocation(path, number) !== location) {
        throw new Error('Invalid folder location.');
    }
    path.forEach(checkName);
    return {path, number};
}

// A dropped directory can expose the callback-based Entries API instead of
// the async iterator returned by the browser's read-only directory picker.
function dropHandle(entry) {
    if (entry.isFile) {
        return {
            kind: 'file', name: entry.name,
            getFile: () => new Promise((resolve, reject) => entry.file(resolve, reject))
        };
    }
    if (!entry.isDirectory) throw new Error('Invalid directory entry.');
    return {
        kind: 'directory', name: entry.name,
        async *values() {
            const reader = entry.createReader();
            while (true) {
                const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
                if (!batch.length) return;
                for (const item of batch) yield dropHandle(item);
            }
        },
        async getDirectoryHandle(name) {
            const child = await new Promise((resolve, reject) => entry.getDirectory(name, {}, resolve, reject));
            return dropHandle(child);
        }
    };
}

async function resolveDirectory(root, path, recent, signal) {
    const location = pageLocation(path, 1);
    for (const page of recent.values()) {
        const directory = page.directories.get(location);
        if (directory) return directory;
    }
    let directory = root;
    for (const name of path) {
        signal.throwIfAborted();
        directory = await directory.getDirectoryHandle(name);
        if (directory.name !== name || directory.kind !== 'directory') {
            throw new Error('The folder has changed.');
        }
    }
    return directory;
}

function release(iterator) {
    // A browser may have already lost access to a dropped directory.
    iterator?.return?.().catch(() => {});
}

// Yield to cancellation and peer events even with buffered directory reads.
// A chain of zero-delay timers would depend on background-tab timer scheduling.
async function yieldToPeer(signal) {
    const {port1, port2} = new MessageChannel();
    try {
        await whileLive(new Promise(resolve => {
            port1.onmessage = resolve;
            port2.postMessage(null);
        }), signal);
    } finally {
        port1.close();
        port2.close();
    }
}

// The next page continues the live iterator. Only a jump outside the recent
// window needs a replay, and replay skips handles without opening any files.
async function readEntries(root, path, number, recent, signal) {
    const previous = recent.get(pageLocation(path, number - 1));
    let iterator = previous?.cursor?.iterator;
    const items = [];
    try {
        if (iterator) {
            items.push(previous.cursor.first);
            previous.cursor = null;
        } else {
            const directory = await resolveDirectory(root, path, recent, signal);
            signal.throwIfAborted();
            iterator = directory.values();
            const offset = (number - 1) * pageSize;
            for (let i = 0; i < offset; ++i) {
                if ((await iterator.next()).done) throw new Error('The folder has changed.');
                if (i % 2048 === 2047) await yieldToPeer(signal);
                signal.throwIfAborted();
            }
        }

        const directories = new Map();
        while (items.length <= pageSize) {
            signal.throwIfAborted();
            const {done, value} = await iterator.next();
            if (done) break;
            items.push(value);
        }
        signal.throwIfAborted();
        if (number > 1 && !items.length) throw new Error('The folder has changed.');
        const hasNext = items.length > pageSize;
        const cursor = hasNext ? {iterator, first: items.pop()} : null;
        // Offsets always count raw entries. Filtering earlier would shift
        // page boundaries on replay and make a run of bad items unbounded.
        const shareable = items.filter(item => validName(item.name));
        for (const item of shareable) {
            if (item.kind === 'directory') {
                directories.set(pageLocation([...path, item.name], 1), item);
            }
        }
        if (hasNext) iterator = null;
        return {items: shareable, directories, cursor, hasNext};
    } finally {
        release(iterator);
    }
}

async function readFile(root, item, signal) {
    if (item.kind !== 'file') return;
    try {
        return await item.getFile();
    } catch (error) {
        signal.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        // Only treat an access denial as file-local if we can establish
        // that the sender still grants access to the shared directory.
        if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
            if (await root.queryPermission?.({mode: 'read'}) !== 'granted') throw error;
        }
    }
}

async function snapshot(root, page, nextId, signal) {
    const entries = [];
    const files = new Map();
    // Bound the number of simultaneous metadata reads. A retained File is
    // the same snapshot used for the size and subsequent transfer.
    for (let start = 0; start < page.items.length; start += 16) {
        signal.throwIfAborted();
        const batch = page.items.slice(start, start + 16);
        const snapshots = await Promise.all(batch.map(item => readFile(root, item, signal)));
        signal.throwIfAborted();
        for (const [i, item] of batch.entries()) {
            const file = snapshots[i];
            if (item.kind === 'directory') {
                entries.push({name: item.name});
            } else if (file?.name === item.name && Number.isSafeInteger(file.size) && file.size >= 0) {
                const id = nextId();
                files.set(id, file);
                entries.push({name: item.name, id, size: file.size});
            }
        }
    }
    return {entries, files};
}

function openSession(root, nextId, parent) {
    const life = linkedLife(parent);
    const recent = new Map();
    let files = new Map();
    let currentLocation;
    let offered;
    let pending;
    let furthest = 0;

    function retire(location) {
        release(recent.get(location)?.cursor?.iterator);
        recent.delete(location);
    }

    life.signal.addEventListener('abort', () => {
        offered = null;
        files.clear();
        for (const location of recent.keys()) retire(location);
    }, {once: true});

    async function read(location, signal) {
        const {number, path} = readLocation(location);
        if (number > furthest + 1) throw new Error('Invalid folder page.');

        // Refresh must see changes to the directory, even on a visited page.
        if (currentLocation === location) {
            for (const key of recent.keys()) retire(key);
        }
        const cached = recent.get(location);
        const page = cached ?? await readEntries(root, path, number, recent, signal);
        try {
            const result = await snapshot(root, page, nextId, signal);
            signal.throwIfAborted();
            // A cached handle can go stale while a child folder is open.
            // Re-enumerate once before omitting an unreadable file.
            if (cached && result.entries.length !== page.items.length) {
                retire(location);
                return read(location, signal);
            }
            recent.delete(location);
            if (recent.size === recentPages) retire(recent.keys().next().value);
            recent.set(location, page);
            furthest = Math.max(furthest, number);
            const response = {name: root.name, location, hasNext: page.hasNext, entries: result.entries};
            offered = {response, files: result.files};
            return response;
        } catch (error) {
            if (!cached) release(page.cursor?.iterator);
            throw error;
        }
    }

    async function list(location, signal) {
        life.signal.throwIfAborted();
        signal?.throwIfAborted();
        pending?.abort();
        offered = null;
        const request = linkedLife(life.signal);
        pending = request;
        signal?.addEventListener('abort', () => request.abort(signal.reason), {once: true, signal: request.signal});
        try {
            // Browser directory reads have no AbortSignal. Release the caller
            // immediately and discard the result of any outstanding OS read.
            return await whileLive(read(location, request.signal), request.signal);
        } finally {
            if (pending === request) pending = null;
            request.abort();
        }
    }

    // Keep serving the displayed page until the peer accepts its replacement.
    // A cancelled or failed navigation can leave the old listing on screen.
    function confirm(page) {
        if (!offered || offered.response !== page) return false;
        currentLocation = page.location;
        files = offered.files;
        offered = null;
        return true;
    }

    return {list, confirm, getFile: id => files.get(id), close: () => life.abort()};
}

export function folderFromDirectory(directory) {
    const root = directory.kind === 'directory' ? directory : dropHandle(directory);
    if (root.kind !== 'directory') throw new Error('Choose a single folder.');
    const name = checkName(root.name);
    // Session replacement must never attach an old download to another File.
    let id = 0;
    return {name, folder: true, open: signal => openSession(root, () => ++id, signal)};
}

// Derive navigation targets here so the explorer never has to interpret
// remote filenames as paths or trust a separate server-provided address.
export function parsePage(text, expectedLocation) {
    if (typeof text !== 'string' || text.length > maxPageBytes || encoder.encode(text).length > maxPageBytes) {
        throw new Error('Invalid folder page size.');
    }
    const {name, location, hasNext, entries} = JSON.parse(text);
    const {number, path} = readLocation(expectedLocation);
    checkName(name);
    if (location !== expectedLocation || typeof hasNext !== 'boolean' || !Array.isArray(entries) ||
        entries.length > pageSize) {
        throw new Error('Invalid folder page.');
    }

    const names = new Set();
    const ids = new Set();
    const children = entries.map(entry => {
        const name = checkName(entry.name);
        if (names.has(name)) throw new Error('Duplicate folder entry.');
        names.add(name);
        if (!Object.hasOwn(entry, 'size') && !Object.hasOwn(entry, 'id')) {
            return {name, id: pageLocation([...path, name], 1)};
        }
        if (!Number.isSafeInteger(entry.id) || entry.id < 1 || ids.has(entry.id) ||
            !Number.isSafeInteger(entry.size) || entry.size < 0) {
            throw new Error('Invalid shared file.');
        }
        ids.add(entry.id);
        return {name, id: entry.id, size: entry.size};
    });

    const breadcrumbs = [{name, location: rootLocation}];
    for (const [level, part] of path.entries()) {
        breadcrumbs.push({name: part, location: pageLocation(path.slice(0, level + 1), 1)});
    }
    return {
        location, name, breadcrumbs, number, entries: children,
        parent:   breadcrumbs.at(-2)?.location ?? null,
        previous: number > 1 ? pageLocation(path, number - 1) : null,
        next:     hasNext ? pageLocation(path, number + 1) : null
    };
}
