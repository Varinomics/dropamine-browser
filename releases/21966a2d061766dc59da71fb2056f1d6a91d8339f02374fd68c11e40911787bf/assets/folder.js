import { linkedLife, whileLive } from './rtc.js';

export const pageSize         = 256;
export const maxPageBytes     = 2 * 1024 * 1024;
const maxFolderBytes = 12 * 1024;
// Preserve the full relative path budget beneath the explicitly shared name,
// including the worst case of six JSON escape bytes for each UTF-16 unit.
export const maxLocationBytes = maxFolderBytes + 6 * 1024 + 3;
const recentPages = 4;
const probeEntries = 128;
const maxDepth = 64;
const encoder = new TextEncoder();
const nameControls = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

export function displayName(name) {
    return name.replace(nameControls, '_');
}

export function thumbnailCandidate(name, size) {
    if (typeof name !== 'string' || (size !== undefined && !(size > 0))) return false;
    if (/\.svg$/i.test(name)) return size === undefined || size <= 1024 * 1024;
    if (/\.pdf$/i.test(name)) return size === undefined || size <= 16 * 1024 * 1024;
    return (size === undefined || size <= 64 * 1024 * 1024) &&
        /\.(?:a?png|jpe?g|jpe|jfif|gif|ico|cur|bmp|webp|avifs?|heic|heif|tiff?|jxl)$/i.test(name);
}

function validName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 1024 &&
        name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

function checkName(name) {
    if (!validName(name)) throw new Error('Invalid folder entry name.');
    return name;
}

export function validModified(value) {
    // JavaScript Date covers 100 million days on either side of the Unix epoch.
    return Number.isInteger(value) && Math.abs(value) <= 8.64e15;
}

// Send an instant, never a title or a time zone. Only whole seconds with a
// four-digit local year can be displayed as a share date.
export function validSharedAt(value) {
    return Number.isSafeInteger(value) && value >= 0 && value % 1000 === 0 &&
        new Date(value).getFullYear() <= 9999;
}

export function shareDate(sharedAt) {
    if (!validSharedAt(sharedAt)) return;
    const date = new Date(sharedAt);
    const two = n => String(n).padStart(2, '0');
    const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(':');
    return day + ' ' + time;
}

export function shareTitle(sharedAt) {
    const stamp = shareDate(sharedAt);
    if (!stamp) return;
    const [day, time] = stamp.split(' ');
    return time + ' · ' + day + ' · dropem.now';
}

// A location contains only names relative to the selected root. A file is
// addressed exclusively by its advertised ID, never by a supplied filename.
function pageLocation(path, number) {
    return JSON.stringify([number, ...path]);
}

export const rootLocation = pageLocation([], 1);

function folderSpace(path, number, shared) {
    const relative = shared ? path.slice(1) : path;
    if (relative.length > maxDepth) return -1;
    return maxFolderBytes - encoder.encode(pageLocation(relative, number)).length;
}

function readLocation(location, shared = true) {
    if (typeof location !== 'string' || location.length > maxLocationBytes ||
        encoder.encode(location).length > maxLocationBytes) {
        throw new Error('Invalid folder location.');
    }
    const parts = JSON.parse(location);
    if (!Array.isArray(parts)) throw new Error('Invalid folder location.');
    const [number, ...path] = parts;
    if (!Number.isSafeInteger(number) || number < 1 || folderSpace(path, number, shared) < 0 ||
        pageLocation(path, number) !== location) {
        throw new Error('Invalid folder location.');
    }
    path.forEach(checkName);
    return {path, number};
}

// A branch spans all pages of one directory. Only return children that can
// themselves be opened within the same depth and encoded location limits.
function branch(location, shared = true) {
    const {path, number} = readLocation(location, shared);
    if (number !== 1) throw new Error('Invalid branch location.');
    const space = folderSpace(path, 1, shared);
    return {
        path,
        accepts(name) {
            // Each extra component contributes its quoted name and a comma.
            return path.length < maxDepth + Number(shared) && validName(name) &&
                encoder.encode(JSON.stringify(name)).length < space;
        }
    };
}

function readPage(text) {
    if (typeof text !== 'string' || text.length > maxPageBytes || encoder.encode(text).length > maxPageBytes) {
        throw new Error('Invalid folder page size.');
    }
    return JSON.parse(text);
}

export function parseFolders(text, expectedLocation, firstOnly = false) {
    const {location, names, hasNext, unknown} = readPage(text);
    const parent = branch(expectedLocation);
    if (location !== expectedLocation || typeof hasNext !== 'boolean' || !Array.isArray(names) ||
        names.length > (firstOnly ? 1 : pageSize) || (hasNext && (firstOnly || !names.length)) ||
        new Set(names).size !== names.length) {
        throw new Error('Invalid folder branch.');
    }
    if (unknown !== undefined) {
        if (unknown !== true || !firstOnly || names.length) throw new Error('Invalid folder probe.');
        return {folders: null, hasNext: false};
    }
    const folders = names.map(name => {
        if (!parent.accepts(name)) throw new Error('Invalid child folder.');
        return {name, location: pageLocation([...parent.path, name], 1)};
    });
    return {folders, hasNext};
}

// Escape directional controls instead of copying them or mistaking them for
// a literal underscore. A literal caret has its own unambiguous spelling.
function addressPart(name) {
    return name.replaceAll('^', '^005e').replace(nameControls,
        c => '^' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function formatAddress(page, entry) {
    const parts = [page.name, ...readLocation(page.location).path].map(addressPart);
    if (entry) parts.push(entry.addressName ?? addressPart(entry.name));
    return parts.join('/');
}

// Addresses are names inside this share. Never interpret them as URLs, host
// filesystem paths or opaque locations supplied by the user.
export function resolveAddress(page, text) {
    if (typeof text !== 'string' || !text || text.length > 5 * maxLocationBytes) return null;
    const address = text.includes('/') ? text : text.replaceAll('\\', '/');
    const root = addressPart(page.name);
    if (address === root) return rootLocation;
    const labelled = address.startsWith(root + '/');
    const suffix = labelled ? address.slice(root.length + 1) : address;
    try {
        const path = labelled || address.startsWith('/') ? [] : readLocation(page.location).path;
        for (const name of suffix.split('/')) {
            if (!name || name === '.') continue;
            if (name === '..') {
                if (!path.length) return null;
                path.pop();
                continue;
            }
            const part = name.replace(/\^([0-9a-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
            if (addressPart(part) !== name) return null;
            path.push(checkName(part));
            if (path.length > maxDepth + 1) return null;
        }
        const location = pageLocation(path, 1);
        readLocation(location);
        return location;
    } catch {
        return null;
    }
}

function directoryEntry(parent, path) {
    return new Promise((resolve, reject) => parent.getDirectory(path, {}, resolve, reject));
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
        kind: 'directory', name: entry.name, entry,
        async *values() {
            const reader = entry.createReader();
            while (true) {
                const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
                if (!batch.length) return;
                for (const item of batch) yield dropHandle(item);
            }
        },
        async getDirectoryHandle(name) {
            return dropHandle(await directoryEntry(entry, name));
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

// Tree expansion never opens a file or descends into a child. Sparse branches
// can still take many browser reads, so let cancellation and other peers run.
async function readFolderNames(iterator, parent, signal, firstOnly, showHidden) {
    const names = [];
    for (let scanned = 0; names.length < pageSize; ++scanned) {
        // A visible row should never trigger a full scan of a large directory.
        // After this many raw entries, let the user expand it to find out.
        if (firstOnly && scanned === probeEntries) return {names, hasNext: false, unknown: true};
        if (scanned && scanned % 2048 === 0) await yieldToPeer(signal);
        signal.throwIfAborted();
        const {done, value} = await iterator.next();
        if (done) return {names, hasNext: false};
        if (value.kind !== 'directory' || !parent.accepts(value.name)) continue;
        if (firstOnly && !showHidden && value.name.startsWith('.')) continue;
        names.push(value.name);
        if (firstOnly) return {names, hasNext: false};
    }
    // Let the next request discover EOF instead of scanning ahead through files.
    return {names, hasNext: true};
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

// Native handles govern access and enumeration. Consult the paired drop
// entry only for the date of a listed directory, inside its original grant.
async function folderModified(root, path, item, signal) {
    let entry = item.entry ?? root.entry;
    if (!entry) return;
    try {
        if (item.queryPermission && await item.queryPermission({mode: 'read'}) !== 'granted') return;
        signal.throwIfAborted();
        if (!item.entry) {
            if (root.queryPermission && await root.queryPermission({mode: 'read'}) !== 'granted') return;
            signal.throwIfAborted();
            // The first segment is the share's alias for the dropped root.
            const relative = [...path.slice(1), item.name].join('/');
            entry = await directoryEntry(entry, relative);
            if (!entry.isDirectory || entry.name !== item.name) return;
            signal.throwIfAborted();
        }
        if (!entry.getMetadata) return;
        const metadata = await new Promise((resolve, reject) => entry.getMetadata(resolve, reject));
        return metadata.modificationTime.getTime();
    } catch {
        // A missing date must leave the folder available for navigation.
        signal.throwIfAborted();
    }
}

async function readItem(root, path, item, signal) {
    if (item.kind === 'directory') return folderModified(root, path, item, signal);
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

function matchesFile(file, item) {
    return file?.name === item.name && Number.isSafeInteger(file.size) && file.size >= 0;
}

async function snapshot(root, path, page, nextId, signal) {
    const entries = [];
    const files = new Map();
    const sources = [];
    // Bound simultaneous metadata reads. Size, modification time and download
    // all come from the same File snapshot.
    for (let start = 0; start < page.items.length; start += 16) {
        signal.throwIfAborted();
        const batch = page.items.slice(start, start + 16);
        const snapshots = await Promise.all(batch.map(item => readItem(root, path, item, signal)));
        signal.throwIfAborted();
        for (const [i, item] of batch.entries()) {
            if (item.kind === 'directory') {
                const entry = {name: item.name};
                if (validModified(snapshots[i])) entry.folderModified = snapshots[i];
                entries.push(entry);
                sources.push(item);
                continue;
            }
            const file = snapshots[i];
            if (matchesFile(file, item)) {
                const id       = nextId(item);
                const entry    = {name: item.name, id, size: file.size};
                const modified = file.lastModified;
                if (validModified(modified)) entry.modified = modified;
                files.set(id, file);
                entries.push(entry);
                sources.push(file);
            }
        }
    }
    return {entries, files, sources};
}

function openSession(root, nextId, parent) {
    const life = linkedLife(parent);
    const recent = new Map();
    const rootIds = new WeakMap();
    let files = new Map();
    let sources = [];
    let currentLocation;
    let offered;
    let pending;
    let furthest = 0;

    // Explicit top-level files never change. Their selections survive additions
    // while files read from a live directory still get fresh snapshot IDs.
    function rootId(item) {
        if (!rootIds.has(item)) rootIds.set(item, nextId());
        return rootIds.get(item);
    }

    function retire(location) {
        release(recent.get(location)?.cursor?.iterator);
        recent.delete(location);
    }

    life.signal.addEventListener('abort', () => {
        offered = null;
        files.clear();
        sources = [];
        for (const location of recent.keys()) retire(location);
    }, {once: true});

    async function read(location, signal) {
        const {number, path} = readLocation(location, !!root.rootPage);
        if (number > furthest + 1) throw new Error('Invalid folder page.');
        const atRoot = root.rootPage && !path.length;

        // A refresh re-reads expanded branches, even at the virtual root.
        // Drop visited listings so opening a branch cannot restore older children.
        if (currentLocation === location) {
            for (const key of recent.keys()) retire(key);
        }
        const cached = recent.get(location);
        const page = atRoot ? root.rootPage(number) : cached ?? await readEntries(root, path, number, recent, signal);
        try {
            const grant = root.rootPage && !atRoot ? root.getDirectoryHandle(path[0]) : root;
            const result = await snapshot(grant, path, page, atRoot ? rootId : nextId, signal);
            signal.throwIfAborted();
            // A cached handle can go stale while a child folder is open.
            // Re-enumerate once before omitting an unreadable file.
            if (cached && result.entries.length !== page.items.length) {
                retire(location);
                return read(location, signal);
            }
            if (!atRoot) {
                recent.delete(location);
                if (recent.size === recentPages) retire(recent.keys().next().value);
                recent.set(location, page);
            }
            furthest = Math.max(furthest, number);
            const response = {name: root.name, location, hasNext: page.hasNext, entries: result.entries};
            if (atRoot) response.rootCount = page.rootCount;
            offered = {response, files: result.files, sources: result.sources};
            return response;
        } catch (error) {
            if (!cached) release(page.cursor?.iterator);
            throw error;
        }
    }

    function requestLife(signal) {
        life.signal.throwIfAborted();
        signal?.throwIfAborted();
        const request = linkedLife(life.signal);
        signal?.addEventListener('abort', () => request.abort(signal.reason), {once: true, signal: request.signal});
        return request;
    }

    // Each expansion owns its iterator, independent of the listing cursor,
    // accepted download targets and any other branch currently being read.
    async function* folders(location, signal, firstOnly = false, showHidden = true) {
        const parent  = branch(location, !!root.rootPage);
        const request = requestLife(signal);
        const active  = request.signal;
        try {
            const directory = await whileLive(resolveDirectory(root, parent.path, recent, active), active);
            active.throwIfAborted();
            const iterator = directory.values();
            active.addEventListener('abort', () => release(iterator), {once: true});
            for (;;) {
                const page = await whileLive(readFolderNames(iterator, parent, active, firstOnly, showHidden), active);
                active.throwIfAborted();
                if (!page.hasNext) request.abort();
                yield {location, ...page};
                if (!page.hasNext) return;
            }
        } finally {
            request.abort();
        }
    }

    async function list(location, signal) {
        const request = requestLife(signal);
        pending?.abort();
        offered = null;
        pending = request;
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
        sources = offered.sources;
        offered = null;
        return true;
    }

    // Pin exactly the visible choices, before a later listing can replace them.
    // The guest supplies positions on the accepted page, never filesystem paths.
    function archive(indices) {
        life.signal.throwIfAborted();
        if (!Array.isArray(indices) || !indices.length || indices.length > sources.length ||
            new Set(indices).size !== indices.length ||
            indices.some(i => !Number.isInteger(i) || i < 0 || i >= sources.length) ||
            (indices.length === 1 && sources[indices[0]].kind !== 'directory')) {
            throw new Error('Invalid archive selection.');
        }
        return indices.map(i => sources[i]);
    }

    return {
        list, folders, confirm, archive, getFile: id => files.get(id), close: () => life.abort(),
        onRootChange: callback => root.onRootChange?.(callback, life.signal)
    };
}

// Traverse only the chosen handles. The producer owns this lifetime across
// reconnections. Any unreadable descendant must fail the entire archive.
async function* archiveDirectory(directory, parts, signal) {
    if (parts.length > maxDepth) throw new Error('Invalid folder depth.');
    yield {parts, file: null};
    signal.throwIfAborted();
    const iterator = directory.values();
    try {
        while (true) {
            signal.throwIfAborted();
            const {done, value: item} = await whileLive(iterator.next(), signal);
            signal.throwIfAborted();
            if (done) return;
            const path = [...parts, checkName(item.name)];
            if (item.kind === 'directory') {
                yield* archiveDirectory(item, path, signal);
            } else {
                if (item.kind !== 'file') throw new Error('Invalid directory entry.');
                const file = await whileLive(item.getFile(), signal);
                signal.throwIfAborted();
                if (!matchesFile(file, item)) throw new Error('The folder has changed.');
                yield {parts: path, file};
            }
        }
    } finally {
        release(iterator);
    }
}

export async function* archiveEntries(roots, signal) {
    for (const root of roots) {
        signal.throwIfAborted();
        if (root.kind === 'directory') yield* archiveDirectory(root, [root.name], signal);
        else yield {parts: [root.name], file: root};
    }
}

export function folderFromDirectory(directory) {
    const root = directory.kind === 'directory' ? directory : dropHandle(directory);
    if (root.kind !== 'directory') throw new Error('Choose a single folder.');
    const name = checkName(root.name);
    // Session replacement must never attach an old download to another File.
    let id = 0;
    return {name, folder: true, open: signal => openSession(root, () => ++id, signal)};
}

// Treat names that commonly alias on extraction as collisions in the share too.
export function nameKey(name) {
    return name.normalize('NFC').toUpperCase().replace(/[<>"|?*]/g, '_');
}

function sharedItem(source, name, directory) {
    if (source instanceof File) {
        const file = name === source.name ? source :
            new File([source], name, {type: source.type, lastModified: source.lastModified});
        return {kind: 'file', name, size: file.size, getFile: async () => file};
    }
    const handle = source.kind === 'directory' ? source : dropHandle(source);
    if (handle.kind !== 'directory') throw new Error('Invalid shared item.');
    if (name === handle.name && !directory) return handle;
    return {
        kind: 'directory', name, entry: directory ?? handle.entry,
        values: () => handle.values(),
        getDirectoryHandle: child => handle.getDirectoryHandle(child),
        queryPermission: handle.queryPermission?.bind(handle)
    };
}

// Chromium can turn a second drop of a.jpg into a (1).jpg, or a (1).jpg
// into a (1) (1).jpg. Keep exact names separate from native handle groups
// and only consider a numbered alias when its unsuffixed item exists.
function sourceKeys(source, handle, has) {
    const key = (source instanceof File ? 'file:' : 'directory:') + source.name;
    if (!handle.isSameEntry) return [key];
    const keys = [key, key + '\0'];
    for (const match of key.matchAll(/ \(\d+\)(?=\.|$)/g)) {
        const base = key.slice(0, match.index) + key.slice(match.index + match[0].length);
        if (has(base)) keys.push(base + '\0');
    }
    return keys;
}

function* candidates(groups) {
    const seen = new Set();
    for (const group of groups) {
        for (const record of group ?? []) {
            if (seen.has(record)) continue;
            seen.add(record);
            yield record;
        }
    }
}

// Compare handles before falling back to what the picker exposes. A File has
// no filesystem identity and a legacy dropped directory has only a name.
async function duplicateSource(records, source, handle, signal) {
    let fallback;
    for (const previous of records) {
        if (previous.handle === handle) return previous;
        if (previous.handle.isSameEntry && handle.isSameEntry) {
            try {
                if (await whileLive(handle.isSameEntry(previous.handle), signal)) return previous;
                continue;
            } catch {
                signal.throwIfAborted();
            }
        }
        if (previous.source.name !== source.name) continue;
        if (!(source instanceof File) ||
            (previous.source.size === source.size && previous.source.lastModified === source.lastModified &&
             (previous.source.webkitRelativePath || '') === (source.webkitRelativePath || ''))) fallback ??= previous;
    }
    return fallback;
}

export function createShareRoot() {
    const items = [];
    const directories = new Map();
    const names = new Map();
    const originals = new Map();
    const changes = new EventTarget();
    const root = {
        kind: 'directory', name: 'Shared',
        async *values() {
            // The root is append-only. Later grants belong to the next expansion.
            const cursor = directories.values();
            for (let left = directories.size; left > 0; --left) yield cursor.next().value;
        },
        getDirectoryHandle(name) {
            const directory = directories.get(name);
            if (!directory) throw new Error('Invalid shared directory.');
            return directory;
        },
        rootPage(number) {
            const start = (number - 1) * pageSize;
            if (start >= items.length) throw new Error('Invalid share page.');
            const end = start + pageSize;
            return {items: items.slice(start, end), hasNext: end < items.length, rootCount: items.length};
        },
        onRootChange(callback, signal) {
            changes.addEventListener('change', () => callback(items.length), {signal});
        }
    };

    async function add(batch, signal = new AbortController().signal) {
        if (!batch.length) throw new Error('No items to share.');
        // Reserve names for the entire batch before making any new grants.
        const reserved = new Map();
        const pending = new Map();
        const gesture = new Map();
        const additions = [];
        const known = key => pending.get(key) ?? originals.get(key);
        function records(key) {
            if (!pending.has(key)) pending.set(key, known(key)?.slice() ?? []);
            return pending.get(key);
        }
        for (const input of batch) {
            signal.throwIfAborted();
            const droppedFile = input.file instanceof File;
            const handle      = droppedFile || input.directory ? input.handle : input;
            const source      = droppedFile ? input.file : handle;
            if ((droppedFile && handle?.kind !== 'file') ||
                (input.directory && handle?.kind !== 'directory') ||
                (!(source instanceof File) && source.kind !== 'directory' && !source.isDirectory)) {
                throw new Error('Invalid shared item.');
            }
            const original = displayName(checkName(source.name));
            const [exact, ...groups] = sourceKeys(source, handle, known);
            // Metadata narrows comparisons within this gesture only. Between
            // gestures an edited file can also gain or lose a numbered suffix.
            const stamp = source instanceof File ? source.size + ':' + source.lastModified : '';
            const current = groups.map(key => key + stamp);
            const matches = [
                known(exact), ...current.map(key => gesture.get(key)), ...groups.map(key => originals.get(key))
            ];
            const duplicate = matches.some(Boolean) &&
                await duplicateSource(candidates(matches), source, handle, signal);
            if (duplicate && (duplicate.handle.isSameEntry || !handle.isSameEntry)) continue;
            // A picker selection can later arrive with a comparable handle.
            // Preserve its snapshot while remembering the stronger identity.
            const record = {source: duplicate ? duplicate.source : source, handle};
            const entries = records(exact);
            if (duplicate) entries[entries.indexOf(duplicate)] = record;
            else entries.push(record);
            for (const key of groups) records(key).push(record);
            for (const key of current) {
                if (!gesture.has(key)) gesture.set(key, []);
                gesture.get(key).push(record);
            }
            if (duplicate) continue;
            const key = nameKey(original);
            let number = reserved.get(key) ?? names.get(key) ?? 1;
            let name = original;
            const dot = source instanceof File ? original.lastIndexOf('.') : -1;
            const split = dot > 0 ? dot : original.length;
            while (names.has(nameKey(name)) || reserved.has(nameKey(name))) {
                name = checkName(original.slice(0, split) + ' (' + ++number + ')' + original.slice(split));
            }
            reserved.set(key, number);
            if (name !== original) reserved.set(nameKey(name), 1);
            additions.push(sharedItem(source, name, input.directory));
        }
        signal.throwIfAborted();
        for (const [identity, records] of pending) originals.set(identity, records);
        if (!additions.length) return false;
        for (const [key, number] of reserved) names.set(key, number);
        for (const item of additions) {
            if (item.kind === 'directory') directories.set(item.name, item);
            items.push(item);
        }
        changes.dispatchEvent(new Event('change'));
        return true;
    }

    return {
        ...folderFromDirectory(root), add,
        get count() { return items.length; },
        item(index) {
            if (!Number.isInteger(index) || index < 0 || index >= items.length) return;
            const {name, kind, size} = items[index];
            return kind === 'file' ? {name, size} : {name, folder: true};
        }
    };
}

// Derive navigation targets here so the explorer never has to interpret
// remote filenames as paths or trust a separate server-provided address.
export function parsePage(text, expectedLocation) {
    const {name: folder, location, hasNext, entries, rootCount, sharedAt} = readPage(text);
    const {number, path} = readLocation(expectedLocation);
    checkName(folder);
    const date = shareDate(sharedAt);
    const name = date ?? folder;
    if (location !== expectedLocation || typeof hasNext !== 'boolean' || !Array.isArray(entries) ||
        entries.length > pageSize) {
        throw new Error('Invalid folder page.');
    }
    if (rootCount !== undefined) {
        const remaining = rootCount - (number - 1) * pageSize;
        if (path.length || !Number.isSafeInteger(rootCount) || remaining < 1 ||
            entries.length !== Math.min(pageSize, remaining) || hasNext !== (remaining > pageSize)) {
            throw new Error('Invalid share root.');
        }
    }

    const names = new Set();
    const ids = new Set();
    const children = entries.map(entry => {
        const name = checkName(entry.name);
        if (names.has(name)) throw new Error('Duplicate folder entry.');
        names.add(name);
        const child = {name};
        if (displayName(name) !== name) child.addressName = addressPart(name);
        const hasDate       = Object.hasOwn(entry, 'modified');
        const hasFolderDate = Object.hasOwn(entry, 'folderModified');
        if (!hasDate && !Object.hasOwn(entry, 'size') && !Object.hasOwn(entry, 'id')) {
            if (hasFolderDate) {
                if (!validModified(entry.folderModified)) throw new Error('Invalid folder date.');
                child.modified = entry.folderModified;
            }
            child.id = pageLocation([...path, name], 1);
            return child;
        }
        if (hasFolderDate || !Number.isSafeInteger(entry.id) || entry.id < 1 || ids.has(entry.id) ||
            !Number.isSafeInteger(entry.size) || entry.size < 0 || (hasDate && !validModified(entry.modified))) {
            throw new Error('Invalid shared file.');
        }
        ids.add(entry.id);
        child.id = entry.id;
        child.size = entry.size;
        if (hasDate) child.modified = entry.modified;
        return child;
    });

    const breadcrumbs = [{name, location: rootLocation}];
    for (const [level, part] of path.entries()) {
        breadcrumbs.push({name: part, location: pageLocation(path.slice(0, level + 1), 1)});
    }
    return {
        location, name, breadcrumbs, number, entries: children, rootCount,
        sharedAt: date ? sharedAt : undefined,
        parent:   breadcrumbs.at(-2)?.location ?? null,
        previous: number > 1 ? pageLocation(path, number - 1) : null,
        next:     hasNext ? pageLocation(path, number + 1) : null
    };
}
