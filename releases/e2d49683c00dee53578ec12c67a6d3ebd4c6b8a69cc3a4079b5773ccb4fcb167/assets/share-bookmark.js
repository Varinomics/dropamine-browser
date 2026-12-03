import { validId, validateSenderIdentity } from './peer.js';

const databaseName = 'dropamine-bookmarks';
const storeName = 'shares';
const storageTimeout = 3000;
const resumePrefix = 'dropamine-resume/';

function timeout() {
    return new DOMException('The browser bookmark store is busy.', 'TimeoutError');
}

async function bookmark(value) {
    if (!value || typeof value !== 'object') return null;
    const { id, owner, handle, name, size, lastModified, proof, enabled } = value;
    if (handle !== null && !(typeof FileSystemFileHandle !== 'undefined' &&
        handle instanceof FileSystemFileHandle && handle.kind === 'file')) return null;
    if (typeof name !== 'string' || !name.length || name.length > 1024 || name.includes('\0') ||
        !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(lastModified) ||
        (proof !== '' && !validId(proof)) || typeof enabled !== 'boolean' ||
        !await validateSenderIdentity({ id, owner })) return null;

    // Project the approved fields before structured cloning. A selected File,
    // a password input or a URL on the caller's object must never be persisted.
    return { id, owner, handle, name, size, lastModified, proof, enabled };
}

function openDatabase(create) {
    return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB) throw new DOMException('IndexedDB is unavailable.', 'NotSupportedError');
        const request = indexedDB.open(databaseName, 1);
        let abandoned = false;
        let missing = false;
        function stop() {
            abandoned = true;
            clearTimeout(timer);
            reject(timeout());
        }
        const timer = setTimeout(stop, storageTimeout);
        request.onblocked = stop;
        request.onupgradeneeded = event => {
            // Opening a recipient link in a new profile just checks for an owner.
            missing = !create && event.oldVersion === 0;
            if (abandoned || missing) request.transaction.abort();
            else request.result.createObjectStore(storeName, { keyPath: 'id' });
        };
        request.onerror = event => {
            clearTimeout(timer);
            if (missing && request.error?.name === 'AbortError') {
                event.preventDefault();
                resolve(null);
            } else {
                reject(request.error);
            }
        };
        request.onsuccess = () => {
            clearTimeout(timer);
            const db = request.result;
            if (abandoned) {
                db.close();
                return;
            }
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

async function transact(id, record) {
    const db = await openDatabase(!!record);
    if (!db) return null;
    try {
        return await new Promise((resolve, reject) => {
            const transaction = record
                ? db.transaction(storeName, 'readwrite', { durability: 'strict' })
                : db.transaction(storeName, 'readonly');
            const store = transaction.objectStore(storeName);
            const request = record ? store.put(record) : store.get(id);
            // A recipient can proceed even if another tab keeps a write transaction open.
            const timer = !record && setTimeout(() => {
                try { transaction.abort(); } catch { /* The completion event is already queued. */ }
                reject(timeout());
            }, storageTimeout);
            transaction.onabort = () => {
                clearTimeout(timer);
                reject(transaction.error ?? new DOMException('The bookmark transaction was aborted.', 'AbortError'));
            };
            transaction.oncomplete = () => {
                clearTimeout(timer);
                resolve(request.result);
            };
        });
    } finally {
        db.close();
    }
}

export async function readBookmark(id) {
    if (!validId(id)) return null;
    const value = await transact(id);
    return value?.id === id ? bookmark(value) : null;
}

export async function writeBookmark(value) {
    const record = await bookmark(value);
    if (!record) throw new TypeError('Invalid share bookmark.');
    await transact(record.id, record);
}

// Off must survive a tab closing before its IndexedDB write completes. An owner
// may resume only when the committed record and this synchronous marker agree.
export function bookmarkMayResume(id) {
    if (!validId(id)) return false;
    try {
        return localStorage.getItem(resumePrefix + id) === '1';
    } catch {
        return false;
    }
}

export function setBookmarkResume(id, enabled) {
    if (!validId(id) || typeof enabled !== 'boolean') return false;
    try {
        if (enabled) localStorage.setItem(resumePrefix + id, '1');
        else localStorage.removeItem(resumePrefix + id);
        return true;
    } catch {
        return false;
    }
}

export async function takeOwnership(id, signal, { wait = false } = {}) {
    if (!validId(id)) throw new TypeError('Invalid share identifier.');
    signal.throwIfAborted();
    const locks = navigator.locks;
    if (!locks) throw new DOMException('Web Locks are unavailable.', 'NotSupportedError');
    const options = wait ? { signal } : { ifAvailable: true };
    return new Promise((resolve, reject) => {
        // The Web Locks API forbids passing a signal together with ifAvailable.
        const canceled = () => reject(signal.reason);
        signal.addEventListener('abort', canceled, { once: true });
        locks.request('dropamine-owner/' + id, options, lock => {
            signal.throwIfAborted();
            if (!lock) {
                resolve(false);
                return;
            }
            const held = new Promise(release => signal.addEventListener('abort', release, { once: true }));
            resolve(true);
            return held;
        }).catch(reject).finally(() => signal.removeEventListener('abort', canceled));
    });
}
