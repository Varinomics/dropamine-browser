import { createSender } from "./peer.js";
import { createShareRoot, shareTitle } from "./folder.js";
import { formatSize, showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const filesOnly = document.documentElement?.hasAttribute("data-files-only");
const initialTitle = document.title;
const fileInput = byId("file-input");
const choose = byId("choose-file");
const chooseFolder = byId("choose-folder");
fileInput.multiple = !filesOnly;
if (!filesOnly) byId("drop-hint").textContent = "or drop items here";
chooseFolder.hidden = filesOnly || typeof window.showDirectoryPicker !== "function";
byId("choose-or").hidden = chooseFolder.hidden;
const dropZone = byId("drop-zone");
const sharedItems = byId("shared-items");
const link = byId("share-link");
const copy = byId("copy-link");
const qr = byId("share-qr");
const downloads = byId("transfer-details");
const copyHelp = ["Copy the selected link."];
let qrRequest = { url: "" };
let share;
let notice;
let additions;
let copyAttempt = 0;
let copyTimer;

function showCopied(copied) {
    clearTimeout(copyTimer);
    if (copied) copyTimer = setTimeout(() => showCopied(false), 1000);
    copy.toggleAttribute("data-copied", copied);
    copy.setAttribute("aria-label", copied ? "Copied" : "Copy link");
}

function resetCopy() {
    ++copyAttempt;
    showCopied(false);
}

async function showQr(url) {
    if (qrRequest.url === url) return;
    const request = { url };
    qrRequest = request;
    qr.hidden = true;
    qr.width = 0;
    if (!url) return;

    try {
        const { drawShareQr } = await import("./share-qr.js");
        // A reconnect can reuse the same URL while the module is loading.
        if (qrRequest !== request) return;
        drawShareQr(qr, url);
        qr.hidden = false;
    } catch {
        // Leave the text link usable even if loading or drawing the QR fails.
        if (qrRequest === request) qr.width = 0;
    }
}

function showSelection(source) {
    if (filesOnly) return showFile(source);
    if (!source || source.count === 1) {
        sharedItems.hidden = true;
        sharedItems.replaceChildren();
        showFile(source?.item(0));
        return;
    }

    // The shared root only grows. Keep existing rows on additions and reconnects.
    const start = sharedItems.children.length;
    if (start === source.count) return;
    showFile();
    const template = byId("shared-item").content.firstElementChild;
    for (let index = start; index < source.count; ++index) {
        const item = source.item(index);
        const row = template.cloneNode(true);
        row.dataset.kind = item.folder ? "folder" : "file";
        row.querySelector("svg").setAttribute("aria-label", item.folder ? "Folder" : "File");
        row.querySelector("span").textContent = item.name;
        sharedItems.append(row);
    }
    sharedItems.hidden = false;
}

function display() {
    const url = share?.url ?? "";
    const sharing = !!share?.sharing && !!url;
    document.title = shareTitle(share?.sharedAt) ?? initialTitle;
    byId("share-info").hidden = !share;
    showSelection(share?.file);
    const action = !share ? "Choose a" : filesOnly ? "Choose another" : "Add a";
    byId("choose-action").textContent = action;
    choose.setAttribute("aria-label", action + " file");
    chooseFolder.setAttribute("aria-label", action + " folder");
    byId("share-controls").hidden = !url;
    link.value = sharing ? url : "";
    link.placeholder = sharing ? "" : url;
    link.disabled = !sharing;
    copy.disabled = !sharing;
    showQr(link.value);
    if (!sharing) resetCopy();
    const connecting = !!share && !sharing;
    byId("sharing-row").hidden = !connecting && !notice;
    byId("sender-note").hidden = !sharing;

    if (notice) showStatus(...notice);
    else if (connecting && share.busy) showStatus("dropem.now is busy. Retrying…");
    else if (connecting) showStatus(share.wasSharing ? "Reconnecting to dropem.now…" : "Connecting…");
}

function cancelAdditions() {
    additions?.life.abort();
    additions = null;
}

function retireShare() {
    cancelAdditions();
    const previous = share;
    share = null;
    document.title = initialTitle;
    showSelection();
    showQr("");
    previous?.life.abort();
    notice = null;
    clearTransfers(downloads);
    resetCopy();
}

async function startSharing(file) {
    if (share) retireShare();
    const sharedAt = Math.floor(Date.now() / 1000) * 1000;
    const selection = { file, sharedAt, life: new AbortController() };
    share = selection;
    display();

    if (!window.isSecureContext || !window.RTCPeerConnection) {
        share = null;
        notice = ["File sharing is unavailable in this browser."];
        display();
        return;
    }

    try {
        selection.url = await createSender(file, {
            sharedAt,
            signal: selection.life.signal,
            folder: file.folder === true,
            onSharing(sharing, reason) {
                if (share !== selection) return;
                selection.sharing = sharing;
                selection.busy = reason === "busy";
                selection.wasSharing ||= sharing;
                notice = null;
                display();
            },
            onDownload(receipt) {
                if (share === selection) showTransfer(downloads, receipt, true, formatSize);
            }
        });
    } catch {
        if (share !== selection) return;
        selection.life.abort();
        share = null;
        notice = ["Couldn’t open this share.", "Choose it again to retry."];
        display();
        return;
    }
    if (share === selection) display();
}

function chooseSources(capture) {
    // Capture picks and drops immediately, then publish complete batches in
    // gesture order. A failed batch still waits its turn. A new tab lifetime
    // or a replacement on a files-only page supersedes outstanding requests.
    if (filesOnly) cancelAdditions();
    const queue = additions ??= { life: new AbortController() };
    const { signal } = queue.life;
    queue.tail = Promise.allSettled([queue.tail, capture(signal)]).then(async ([, result]) => {
        if (signal.aborted) return;
        try {
            if (result.status === "rejected") throw result.reason;
            const batch = result.value;
            if (filesOnly) {
                if (batch.length === 1 && batch[0] instanceof File) startSharing(batch[0]);
                return;
            }
            const root = share?.file ?? createShareRoot();
            if (!await root.add(batch, signal) || signal.aborted) return;
            notice = null;
            if (share) display();
            else startSharing(root);
        } catch (error) {
            if (signal.aborted || error?.name === "AbortError") return;
            notice = [share ? "Couldn’t add items." : "Couldn’t open this share."];
            display();
        }
    });
}

function snapshotFile(file) {
    // Chromium can defer the disk snapshot until the first metadata read.
    // Take it now, before a handle or earlier selection can delay publication.
    void file?.size;
    return file;
}

async function droppedSource(item, fallback, signal) {
    // Capture every drop API before yielding. A directory can also appear
    // in the FileList as a zero-byte file. Native handles retain identity
    // across gestures even when each drop produces a new legacy entry.
    const entry = item.webkitGetAsEntry?.();
    const file = entry?.isDirectory ? null : snapshotFile(item.getAsFile?.() ?? fallback);
    if (item.getAsFileSystemHandle && (!filesOnly || !entry)) {
        const handle = await item.getAsFileSystemHandle();
        signal.throwIfAborted();
        if (handle?.kind === "directory") {
            // Only the entry from this same drop can supply folder dates.
            return entry?.isDirectory && entry.name === handle.name ? { directory: entry, handle } : handle;
        }
        if (handle?.kind === "file") {
            // The handle identifies the source, but reopening it when this
            // batch reaches the front could share a later version of the file.
            const snapshot = file ?? snapshotFile(await handle.getFile());
            return filesOnly ? snapshot : { file: snapshot, handle };
        }
        if (!entry) throw new Error("Missing drop handle.");
    }
    if (entry?.isDirectory) return entry;
    if (file) return file;
    if (entry?.isFile) return snapshotFile(await new Promise((resolve, reject) => entry.file(resolve, reject)));
    throw new Error("Missing dropped file.");
}

async function pickFolder() {
    return [await window.showDirectoryPicker({mode: "read"})];
}

choose.addEventListener("click", () => fileInput.click());
if (!chooseFolder.hidden) {
    chooseFolder.addEventListener("click", () => chooseSources(pickFolder));
}
fileInput.addEventListener("change", () => {
    const files = fileInput.files;
    if (files.length) chooseSources(async () => Array.from(files, snapshotFile));
    fileInput.value = "";
});
for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, event => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    });
}
dropZone.addEventListener("dragover", event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragleave", event => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("dragging");
});
dropZone.addEventListener("drop", event => {
    event.preventDefault();
    dropZone.classList.remove("dragging");
    const { files, items } = event.dataTransfer;
    const entries = Array.from(items ?? []).filter(item => item.kind === "file");
    if (filesOnly && (entries.length > 1 || files.length > 1)) {
        cancelAdditions();
        notice = ["Choose one file at a time."];
        display();
        return;
    }
    if (entries.length) {
        const aligned = files.length === entries.length;
        chooseSources(signal => Promise.all(entries.map((item, index) =>
            droppedSource(item, aligned ? files[index] : null, signal))));
    } else if (files.length) {
        chooseSources(async () => Array.from(files, snapshotFile));
    }
});

copy.addEventListener("click", async () => {
    if (copy.disabled) return;
    const attempt = ++copyAttempt;
    const value = link.value;
    let copied = true;
    try {
        await navigator.clipboard.writeText(value);
    } catch {
        copied = false;
    }
    if (attempt !== copyAttempt || copy.disabled || value !== link.value) return;
    showCopied(copied);
    if (!copied) {
        notice = copyHelp;
        display();
        link.focus();
        link.select();
    } else if (notice === copyHelp) {
        notice = null;
        display();
    }
});

window.addEventListener("pagehide", retireShare);
window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    clearTransfers(downloads);
    display();
});
display();
