// The picker writes atomically to the user's chosen destination. Browsers without
// it stage the verified download in origin-private storage and expose a File URL.
const directoryName = 'dropamine-downloads';
const temporaryName = /^\d{13}-[0-9a-f-]{36}$/;
const downloadGrace = 60 * 60 * 1000;

function unsupported() {
    return new DOMException('This browser cannot save the file here.', 'NotSupportedError');
}

function lockName(entry) {
    return directoryName + '/' + entry;
}

// A browser download may still be reading its backing File after pagehide. This
// timestamp belongs to the local random staging entry and contains no share data.
function handedOffAt(entry) {
    try { return Number(localStorage.getItem(lockName(entry))); } catch { return 0; }
}

async function removeEntry(directory, name) {
    await directory.removeEntry(name);
    try { localStorage.removeItem(lockName(name)); } catch {}
}

// Keep active transfers and files offered for saving in other tabs. A crashed tab
// releases its Web Lock automatically. Allow time for an initiated download to
// finish reading its backing file after its tab closes.
async function removeAbandoned(directory) {
    for await (const name of directory.keys()) {
        if (!temporaryName.test(name) || Date.now() - Number(name.slice(0, 13)) < downloadGrace) continue;
        await navigator.locks.request(lockName(name), {ifAvailable: true}, async lock => {
            if (lock && Date.now() - handedOffAt(name) >= downloadGrace) {
                await removeEntry(directory, name).catch(() => {});
            }
        });
    }
}

if (typeof globalThis.window?.showSaveFilePicker !== 'function'
    && globalThis.navigator?.storage?.getDirectory && navigator.locks?.request) {
    navigator.storage.getDirectory()
        .then(root => root.getDirectoryHandle(directoryName))
        .then(removeAbandoned)
        .catch(() => {});
}

async function downloadDirectory() {
    if (!navigator.storage?.getDirectory || !navigator.locks?.request) throw unsupported();
    const root = await navigator.storage.getDirectory().catch(error => {
        // Restricted browsing modes can expose OPFS but deny access to its root.
        if (error.name === 'SecurityError' || error.name === 'UnknownError') throw unsupported();
        throw error;
    });
    const directory = await root.getDirectoryHandle(directoryName, {create: true});
    await removeAbandoned(directory);
    return directory;
}

async function holdEntry(name, signal) {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await new Promise((resolve, reject) => {
        navigator.locks.request(lockName(name), signal ? {signal} : {}, () => {
            resolve();
            return hold;
        }).catch(reject);
    });
    return release;
}

async function openWriter(handle, signal) {
    signal?.throwIfAborted();
    if (!handle.createWritable) throw unsupported();
    const writer = await handle.createWritable();
    if (signal?.aborted) {
        await writer.abort().catch(() => {});
        signal.throwIfAborted();
    }
    return writer;
}

export async function openDestination({name}, {signal} = {}) {
    signal?.throwIfAborted();
    if (typeof window.showSaveFilePicker === 'function') {
        // Call before yielding: the browser requires the Download button's activation.
        const handle = await window.showSaveFilePicker({suggestedName: name});
        const writer = await openWriter(handle, signal);
        return {
            write: bytes => writer.write(bytes),
            abort: () => writer.abort(),
            async finish() {
                await writer.close();
                return null;
            }
        };
    }

    const directory = await downloadDirectory();
    const entry = Date.now() + '-' + crypto.randomUUID();
    const release = await holdEntry(entry, signal);
    let handle;
    let writer;
    async function remove() {
        try {
            if (handle) await removeEntry(directory, entry);
        } finally {
            release();
        }
    }

    try {
        handle = await directory.getFileHandle(entry, {create: true});
        writer = await openWriter(handle, signal);
    } catch (error) {
        await remove().catch(() => {});
        throw error;
    }
    return {
        write: bytes => writer.write(bytes),
        async abort() {
            await writer.abort().catch(() => {});
            await remove();
        },
        async finish() {
            await writer.close();
            const file = await handle.getFile();
            const url = URL.createObjectURL(file);
            let disposed = false;
            return {
                url, name,
                async dispose({afterDownload = false} = {}) {
                    if (disposed) return;
                    disposed = true;
                    if (afterDownload) {
                        try { localStorage.setItem(lockName(entry), String(Date.now())); } catch {}
                        release();
                        setTimeout(() => {
                            URL.revokeObjectURL(url);
                            removeEntry(directory, entry).catch(() => {});
                        }, downloadGrace);
                    } else {
                        URL.revokeObjectURL(url);
                        await remove().catch(() => {});
                    }
                }
            };
        }
    };
}
