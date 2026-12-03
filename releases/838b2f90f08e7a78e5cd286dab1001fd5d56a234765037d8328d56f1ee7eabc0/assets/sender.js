import { createSender, createSenderIdentity, passwordProof } from "./peer.js";
import { bookmarkMayResume, readBookmark, setBookmarkResume, takeOwnership, writeBookmark } from "./share-bookmark.js";
import { formatSize, showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

function metadata({ name, size, lastModified }) {
    return { name, size, lastModified };
}

function matches(file, record) {
    return file.name === record.name && file.size === record.size && file.lastModified === record.lastModified;
}

function shareUrl(id) {
    const url = new URL("/share/", location.origin);
    url.hash = id;
    return url.href;
}

export function startSender(bookmark) {
    const byId = id => document.getElementById(id);
    const fileInput = byId("file-input");
    const choose = byId("choose-file");
    const dropZone = byId("drop-zone");
    const dropHint = byId("drop-hint");
    const protect = byId("use-password");
    const password = byId("share-password");
    const link = byId("share-link");
    const copy = byId("copy-link");
    const toggle = document.querySelector("#sharing-row button");
    const downloads = byId("transfer-details");
    let share;
    let selecting = false;
    let suspended = false;
    let pageVersion = 0;
    let nativePicker = typeof window.showOpenFilePicker === "function";

    function display() {
        const s = share;
        const known = s?.file || s?.record;
        const hosting = !!s?.host?.sharing;
        const ready = s?.mode === "owner";
        const busy = selecting || !!s?.busy || !!s?.savingOff || (!!s && !ready);
        showFile(known);
        byId("share-controls").hidden = !known;
        byId("sharing-row").hidden = !known;
        byId("password-group").hidden = !protect.checked;
        protect.disabled = busy || hosting || !!s?.auto || !!s?.resumeOnPermission || !!s?.retryOff;
        password.disabled = protect.disabled || !protect.checked;
        password.placeholder = s?.keepProof ? "Password unchanged" : "";
        link.value = s?.host?.link || (s?.stored ? shareUrl(s.record.id) : "");
        byId("link-group").hidden = !link.value;
        choose.disabled = busy;
        choose.textContent = s?.source === "permission" ? "Allow file access" : s?.source === "missing"
            ? "Choose the original file" : known ? "Choose another file" : "Choose a file";
        const wantsOff = hosting || s?.auto || s?.resumeOnPermission || s?.retryOff;
        toggle.textContent = s?.retryOff ? "Save sharing off" : wantsOff ? "Turn sharing off" : "Turn sharing on";
        toggle.disabled = busy || (!wantsOff && (!s?.connected || !s.file ||
            (protect.checked && !password.value && !s.keepProof)));
        byId("sender-note").hidden = !hosting;
        if (!s) return;
        if (s.notice) showStatus(...s.notice);
        else if (s.mode === "waiting") showStatus("Sharing is open in another tab.");
        else if (s.busy === "off" || s.savingOff) showStatus("Turning sharing off…");
        else if (s.source === "permission") showStatus("Allow access to the original file.");
        else if (s.source === "missing") showStatus("Choose the original file to resume this share.");
        else if (s.source === "changed") showStatus("The file has changed.", "Turn sharing on to share the updated file.");
        else if (hosting) showStatus("Sharing is on.");
        else if (s.connected) showStatus("Sharing is off.");
        else if (s.wasConnected) showStatus("Sharing is off.", "Reconnecting to Dropamine…");
        else showStatus("Connecting…");
    }

    function enter(record, file, stored) {
        const s = { record, file, stored, lock: new AbortController(), writes: Promise.resolve(), mode: "opening",
            connected: false, wasConnected: false, revision: 0, savingOff: 0, keepProof: !!record?.proof };
        share = s;
        clearTransfers(downloads);
        password.value = "";
        protect.checked = s.keepProof;
        copy.textContent = "Copy link";
        dropHint.textContent = "or drop one here";
        fileInput.value = "";
        display();
        return s;
    }

    function leave() {
        if (!share) return;
        const previous = share;
        share = null;
        previous.host?.close();
        // Let already-issued local state changes commit before another tab can become the owner.
        previous.writes.finally(() => previous.lock.abort());
    }

    // A disconnect may revoke sharing while a password or IndexedDB operation is in flight.
    // Order accepted writes under the owner lock, including an Off action before the tab closes.
    function save(s, changes, durable = s.stored) {
        if (s !== share) return Promise.reject(new DOMException("Share closed", "AbortError"));
        const write = s.writes.then(async () => {
            const next = { ...s.record, ...changes };
            if (durable) await writeBookmark(next);
            s.record = next;
        });
        s.writes = write.catch(() => {});
        return write;
    }

    function disarm(s) {
        ++s.revision;
        s.auto = false;
        s.resumeOnPermission = false;
        // A tab can be discarded before an IndexedDB transaction even opens.
        if (s.stored) setBookmarkResume(s.record.id, false);
    }

    async function saveOff(s) {
        disarm(s);
        ++s.savingOff;
        try {
            await save(s, { enabled: false });
            s.retryOff = false;
            return true;
        } catch {
            s.retryOff = true;
            s.notice = ["Couldn’t save the off setting.", "Try again before closing this tab."];
            return false;
        } finally {
            --s.savingOff;
        }
    }

    function setProtection(s) {
        password.value = "";
        s.keepProof = !!s.record.proof;
        protect.checked = s.keepProof;
    }

    async function turnOn(s, automatic = false) {
        const action = {};
        s.turn = action;
        s.auto = false;
        s.busy = "on";
        s.notice = null;
        const version = ++s.revision;
        const current = () => s === share && s.revision === version;
        display();
        try {
            if (s.record.handle) {
                let selected;
                try {
                    selected = await s.record.handle.getFile();
                } catch (error) {
                    if (!current()) return;
                    s.file = null;
                    s.source = error.name === "NotAllowedError" ? "permission" : "missing";
                    await saveOff(s);
                    return;
                }
                if (!current()) return;
                if (!matches(selected, s.file)) {
                    s.file = selected;
                    s.source = "changed";
                    await saveOff(s);
                    return;
                }
                s.file = selected;
            }
            const verifier = automatic ? s.record.proof : !protect.checked ? "" : password.value
                ? await passwordProof(s.record.id, password.value) : s.record.proof;
            if (!current()) return;
            if (automatic && !bookmarkMayResume(s.record.id)) {
                await saveOff(s);
                return;
            }
            if (!automatic) await save(s, { ...metadata(s.file), proof: verifier, enabled: true });
            if (!current()) return;
            await s.host.enableProof(s.file, verifier);
            if (!current() || !s.host.sharing) return;
            if (s.stored && !automatic) setBookmarkResume(s.record.id, true);
            s.source = null;
            setProtection(s);
        } catch {
            if (!current()) return;
            if (await saveOff(s)) s.notice = ["Couldn’t start sharing.", "Check the connection and try again."];
        } finally {
            if (s === share && s.busy === "on" && s.turn === action) {
                s.busy = null;
                display();
            }
        }
    }

    async function connect(s) {
        const host = await createSender(state => {
            if (s !== share) return;
            const lost = s.connected && !state.connected;
            s.connected = state.connected;
            s.wasConnected ||= state.connected;
            if (lost) {
                ++s.revision;
                s.auto = false;
                if (s.record.enabled || s.busy === "on") {
                    s.busy = "off";
                    saveOff(s).finally(() => {
                        if (s === share) { s.busy = null; display(); }
                    });
                }
            }
            if (state.connected && s.auto && !s.busy && s.host) turnOn(s, true);
            display();
        }, downloads && (receipt => {
            if (share === s) showTransfer(downloads, receipt, true, formatSize);
        }), s.record);
        if (s !== share) { host.close(); return; }
        s.host = host;
        s.mode = "owner";
        s.connected = host.connected;
        if (s.connected && s.auto) turnOn(s, true);
        display();
    }

    async function createShare(file, handle) {
        const s = enter(null, file, false);
        if (!window.isSecureContext || !window.RTCPeerConnection) {
            s.mode = "owner";
            s.notice = ["File sharing is unavailable in this browser."];
            display();
            return;
        }
        try {
            const identity = await createSenderIdentity();
            if (s !== share) return;
            s.record = { ...identity, ...metadata(file), handle, proof: "", enabled: false };
            let acquired;
            try { acquired = await takeOwnership(identity.id, s.lock.signal); }
            catch { /* Without Web Locks a newly generated share can still be hosted in this tab. */ }
            if (s !== share) return;
            if (acquired === false) throw new Error("Identity in use");
            if (acquired) {
                try {
                    try {
                        await save(s, {}, true);
                    } catch (error) {
                        if (!handle || s !== share) throw error;
                        await save(s, { handle: null }, true);
                    }
                    if (s !== share) return;
                    s.stored = true;
                    history.replaceState(null, "", shareUrl(identity.id));
                } catch {
                    if (s !== share) return;
                    // Private browsing or disabled storage can still host an ordinary one-tab share.
                    if (!s.stored) s.lock.abort();
                }
            }
            await connect(s);
        } catch {
            if (s !== share) return;
            s.mode = "owner";
            s.notice = ["Couldn’t open this share.", "Choose the file again to retry."];
            display();
        }
    }

    async function restore(bookmark) {
        const s = enter(bookmark, null, true);
        try {
            if (!await takeOwnership(bookmark.id, s.lock.signal)) {
                if (s !== share) return;
                s.mode = "waiting";
                display();
                await takeOwnership(bookmark.id, s.lock.signal, { wait: true });
            }
            if (s !== share) return;
            const record = await readBookmark(bookmark.id);
            if (s !== share) return;
            if (!record) { location.reload(); return; }
            s.record = record;
            s.mode = "opening";
            setProtection(s);
            if (record.handle) {
                try {
                    const permission = await record.handle.queryPermission({ mode: "read" });
                    if (s !== share) return;
                    if (permission === "granted") {
                        s.file = await record.handle.getFile();
                        if (!matches(s.file, record)) s.source = "changed";
                    } else s.source = "permission";
                } catch (error) {
                    s.source = error.name === "NotAllowedError" ? "permission" : "missing";
                }
            } else s.source = "missing";
            if (s !== share) return;
            const resume = record.enabled && bookmarkMayResume(record.id);
            s.auto = resume && !s.source;
            s.resumeOnPermission = resume && s.source === "permission";
            if (record.enabled && !s.auto && !s.resumeOnPermission) await saveOff(s);
            if (s === share) await connect(s);
        } catch {
            if (s !== share) return;
            s.mode = "unavailable";
            s.notice = ["Couldn’t reopen this bookmark."];
            display();
        }
    }

    async function accept(file, handle, granted) {
        const s = share;
        if (s && (s.mode !== "owner" || s.busy)) return;
        if (s && !s.file) {
            // A re-selection without a persisted handle can only confirm the recorded metadata;
            // it never restores the old ON intent. Use handle identity when both are available.
            let original = matches(file, s.record);
            if (s.record.handle && handle) {
                original = s.record.handle === handle || await s.record.handle.isSameEntry(handle);
            }
            if (s !== share) return;
            if (!original) {
                s.notice = ["Choose the original file for this link."];
                display();
                return;
            }
            // Only a permission grant on the exact stored handle may honor its prior On intent.
            const resume = granted && s.resumeOnPermission && handle === s.record.handle && matches(file, s.record)
                && bookmarkMayResume(s.record.id);
            s.resumeOnPermission = false;
            if (!resume) {
                disarm(s);
                await save(s, { handle, enabled: false });
            }
            if (s !== share) return;
            s.file = file;
            s.source = matches(file, s.record) ? null : "changed";
            s.notice = null;
            if (resume) {
                s.auto = true;
                if (s.connected) await turnOn(s, true);
            }
            display();
            return;
        }
        if (s?.record) {
            s.busy = "off";
            s.notice = null;
            disarm(s);
            s.host?.disable();
            display();
            if (!await saveOff(s) || s !== share) {
                s.busy = null;
                display();
                return;
            }
        }
        leave();
        history.replaceState(null, "", "/");
        await createShare(file, handle);
    }

    async function pick(acquire) {
        const s = share;
        const version = pageVersion;
        if (suspended || selecting || (s && (s.mode !== "owner" || s.busy || s.savingOff))) return;
        selecting = true;
        if (s) s.notice = null;
        display();
        try {
            const next = acquire();
            const chosen = next instanceof Promise ? await next : next;
            if (version !== pageVersion || s !== share || !chosen) return;
            await accept(chosen.file, chosen.handle ?? null, chosen.granted);
        } catch (error) {
            if (s === share && error.name !== "AbortError") {
                if (s) s.notice = ["Couldn’t open that file.", "Choose it again to retry."];
                else dropHint.textContent = "Couldn’t open that file. Choose it again.";
            }
        } finally {
            selecting = false;
            display();
        }
    }

    choose.addEventListener("click", () => {
        if (share?.source === "permission") {
            const s = share;
            pick(async () => {
                const handle = s.record.handle;
                try {
                    if (await handle.requestPermission({ mode: "read" }) === "granted") {
                        return { handle, file: await handle.getFile(), granted: true };
                    }
                } catch { /* The original entry may need to be located again. */ }
                if (s !== share) return;
                s.source = "missing";
                if (s.resumeOnPermission) await saveOff(s);
            });
        } else if (nativePicker) {
            pick(async () => {
                try {
                    const [handle] = await window.showOpenFilePicker({ multiple: false });
                    return { handle, file: await handle.getFile() };
                } catch (error) {
                    if (error.name !== "NotSupportedError" && error.name !== "SecurityError") throw error;
                    nativePicker = false;
                    dropHint.textContent = "Choose again to open the file picker.";
                }
            });
        } else {
            fileInput.click();
        }
    });
    fileInput.addEventListener("change", () => {
        const file = fileInput.files[0];
        fileInput.value = "";
        if (file) pick(() => ({ file }));
    });
    for (const type of ["dragover", "drop"]) {
        window.addEventListener(type, event => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        });
    }
    dropZone.addEventListener("dragover", event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = choose.disabled ? "none" : "copy";
        if (!choose.disabled) dropZone.classList.add("dragging");
    });
    dropZone.addEventListener("dragleave", event => {
        if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("dragging");
    });
    dropZone.addEventListener("drop", event => {
        event.preventDefault();
        dropZone.classList.remove("dragging");
        if (choose.disabled) return;
        const files = event.dataTransfer.files;
        if (files.length === 1) {
            const file = files[0];
            const item = [...event.dataTransfer.items].find(entry => entry.kind === "file");
            pick(async () => {
                // Capture the handle during the drop event while the data store is readable.
                const handle = await item?.getAsFileSystemHandle?.().catch(() => null);
                if (handle?.kind === "directory") return;
                return { file: handle ? await handle.getFile() : file, handle };
            });
        } else if (files.length > 1) {
            byId("sharing-row").hidden = false;
            showStatus("Choose one file at a time.");
        }
    });

    protect.addEventListener("change", async () => {
        const s = share;
        if (!s || protect.disabled) return;
        if (!protect.checked) {
            password.value = "";
            s.keepProof = false;
            if (s.record.proof) {
                s.busy = "password";
                display();
                try { await save(s, { proof: "", enabled: false }); }
                catch {
                    if (s !== share) return;
                    setProtection(s);
                    s.notice = ["Couldn’t save the password change."];
                }
                s.busy = null;
            }
        }
        display();
        if (protect.checked) password.focus();
    });
    password.addEventListener("input", display);
    toggle.addEventListener("click", async () => {
        const s = share;
        if (!s || toggle.disabled || s.busy) return;
        if (s.host?.sharing || s.auto || s.resumeOnPermission || s.retryOff) {
            s.busy = "off";
            disarm(s);
            s.notice = null;
            s.host?.disable();
            display();
            await saveOff(s);
            s.busy = null;
            if (s === share) display();
        } else await turnOn(s);
    });
    copy.addEventListener("click", async () => {
        const value = link.value;
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            if (value === link.value) copy.textContent = "Copied";
        } catch {
            if (value !== link.value) return;
            link.focus();
            link.select();
            showStatus("Copy the selected link.");
        }
    });

    window.addEventListener("pagehide", () => { suspended = true; ++pageVersion; leave(); });
    window.addEventListener("pageshow", event => {
        if (!event.persisted) return;
        suspended = false;
        selecting = false;
        const id = location.hash.slice(1);
        if (id && location.pathname === "/share/") location.reload();
        else { clearTransfers(downloads); display(); }
    });
    if (bookmark) restore(bookmark);
    else display();
}

if (location.pathname === "/" && document.getElementById("file-input")) {
    window.addEventListener("hashchange", () => location.reload());
    startSender(null);
}
