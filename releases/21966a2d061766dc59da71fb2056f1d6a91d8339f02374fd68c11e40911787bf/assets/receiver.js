import { isFolderInvitation, openFolder, readInvitation, receiveShare } from "./peer.js";
import { failure } from "./rtc.js";
import { openDestination } from "./save.js";
import { displayName, rootLocation, shareTitle } from "./folder.js";
import { archiveInfo, fileInfo } from "./transfer.js";
import { showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const filesOnly = document.documentElement?.hasAttribute("data-files-only");
const download = byId("download-button");
const downloadLabel = byId("download-label");
const fileLabel = "Download file";
const archiveLabel = "Download as archive";
const downloadStarted = "Download started.";
const firstCheckDelay = 5000;
const save = byId("save-file");
const retry = byId("retry-button");
const progress = byId("download-progress");
const senderNote = byId("sender-note");
const listing = byId("folder-browser");
const explorerScreen = byId("explorer-screen");
const main = document.querySelector("main");
const details = byId("transfer-details");
const shareHeading = byId("share-title");
const initialTitle = document.title;

let invitation = readInvitation();
let folderLink = isFolderInvitation();
let session = null;
let folder = null;
let folderError = null;
let pageRequest = null;
let pendingRootCount = 0;
let directory = null;
let selectedFile = null;
let explorer;
let explorerLoad;
let active = null;
let picking = false;
let destinationRequest = null;
let savedFile = null;
let showingOutcome = false;
let handedToBrowser = false;
let pollTimer;
let polling = false;
let checkDelay = firstCheckDelay;

async function loadExplorer() {
    const style = document.createElement("link");
    style.rel  = "stylesheet";
    style.href = new URL("./explorer.css", import.meta.url).href;
    const ready = new Promise((resolve, reject) => {
        style.onload  = resolve;
        style.onerror = reject;
        document.head.append(style);
    });
    try {
        const [{ createExplorer }] = await Promise.all([import("./explorer.js"), ready]);
        return createExplorer;
    } catch (error) {
        style.remove();
        explorerLoad = null;
        console.debug("Folder explorer load failed", error);
        throw failure("explorer");
    }
}

function setBrowsing(browsing) {
    shareHeading.hidden = browsing;
    shareHeading.parentElement.setAttribute("aria-labelledby", browsing ? "file-name" : shareHeading.id);
}

function archiveDestination() {
    const now = new Date();
    const two = n => String(n).padStart(2, "0");
    const year = String(now.getFullYear()).padStart(4, "0");
    const date = `${year}.${two(now.getMonth() + 1)}.${two(now.getDate())}`;
    const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
    return { name: `dropem-${date}.${time}.zip`, size: null };
}

function showEntry(entry, archive) {
    if (entry.ids) return showFile(archive ?? archiveDestination());
    const path = directory.breadcrumbs.slice(1).map(crumb => crumb.name);
    path.push(entry.name);
    showFile({ name: path.join(" / "), size: entry.size });
}

function presentSelection(savedEntry) {
    // Keep an active download or a verified file awaiting Save visible across navigation.
    if (!directory || active || savedFile) return;
    // Keep the receipt and actual ZIP name through the browser handoff.
    const started = !!savedEntry && savedEntry === selectedFile;
    if (!started) clearTransferView();
    senderNote.hidden = started;
    if (selectedFile) {
        if (!started) showEntry(selectedFile);
        if (selectedFile.ids) downloadLabel.textContent = archiveLabel;
        download.hidden = download.disabled = false;
        showingOutcome = started;
        showStatus(started ? downloadStarted : "Ready to download.");
    } else {
        showStatus("Choose a file to download.");
    }
}

function downloadTarget(id) {
    if (typeof id === "number") {
        const entry = directory.entries.find(item => item.id === id);
        if (!entry) return null;
        // A refresh after an addition preserves the pinned file and its status.
        return selectedFile?.id === id ? selectedFile : entry;
    }
    if (!Array.isArray(id) || directory.archive !== 1 || !id.length ||
        (id.length === 1 && typeof id[0] !== "string")) return null;

    // Archive only a distinct selection from the displayed page. Keep visible order.
    const available = new Set(directory.entries.map(item => item.id));
    if (!id.every(value => available.delete(value))) return null;
    if (selectedFile?.ids?.length === id.length && id.every((value, i) => value === selectedFile.ids[i])) {
        return selectedFile;
    }
    return { ids: id };
}

function selectionChanged(id) {
    if (!directory || (pageRequest && !pageRequest.passive)) return;
    const entry = downloadTarget(id);
    if (selectedFile === entry) return;
    selectedFile = entry;
    presentSelection();
}

function openDownload(entry) {
    if (!entry || !directory || active || (!listing.hidden && pageRequest && !pageRequest.passive)) return;
    if (savedFile) {
        save.focus();
        return;
    }
    void receive(entry);
}

function openFile(id) {
    if (directory && typeof id === "number") openDownload(downloadTarget(id));
}

function downloadAction() {
    const entry = selectedFile;
    if (!entry) return null;
    return {
        label: entry.ids ? archiveLabel : fileLabel,
        run: active || savedFile ? null : () => {
            if (entry === selectedFile) openDownload(entry);
        }
    };
}

// Match Save's labels without changing the offered page, file IDs or directory locations.
function label(item) {
    return { ...item, name: displayName(item.name) };
}

function requestThumbnail(page, id, signal) {
    if (signal.aborted || page !== directory) return null;
    return folder?.thumbnail(id, signal);
}

async function requestFolders(location, signal, firstOnly = false, showHidden = true) {
    // Expanding a branch never replaces the accepted page or its download grants.
    const peer = folder;
    if (!peer || signal.aborted) throw failure("cancelled");
    const items = await peer.folders(location, signal, firstOnly, showHidden);
    if (peer !== folder || signal.aborted) throw failure("cancelled");
    // A bounded probe can stop before it finds a child. Keep that branch expandable.
    return items === null ? null : items.map(label);
}

function installListing(peer, page, installPage) {
    const visible = {
        ...label(page),
        breadcrumbs: page.breadcrumbs.map(label),
        entries:     page.entries.map(label)
    };
    if (installPage) {
        if (!installPage(visible)) return false;
    } else if (!listing.hidden) {
        explorer.setFolder(visible);
    }

    // Keep the previous file IDs valid until the explorer commits the new list.
    if (peer !== folder) return false;
    if (!peer.accept(page)) {
        peer.close();
        return false;
    }
    directory = visible;
    document.title = shareTitle(page.sharedAt) ?? initialTitle;
    return true;
}

// A picker may open against the accepted page while an append is in flight.
// Refresh after the sender pins the target or the picker is dismissed.
function deferRoot(page) {
    if (!listing.inert) return false;
    pendingRootCount ||= page.rootCount;
    return true;
}

async function requestPage(location, installPage, passive = false) {
    const peer = folder;
    if (!peer) return false;
    pageRequest?.abort();
    const operation = new AbortController();
    operation.passive = passive;
    pageRequest = operation;
    if (!passive) {
        selectedFile = null;
        presentSelection();
    }
    try {
        const page = await peer.list(location, operation.signal);
        if (pageRequest !== operation || (passive && deferRoot(page))) return false;
        return installListing(peer, page, installPage);
    } catch (error) {
        if (pageRequest !== operation) return false;
        throw error;
    } finally {
        if (pageRequest === operation) pageRequest = null;
    }
}

function clearListing() {
    pageRequest?.abort();
    pageRequest = null;
    pendingRootCount = 0;
    directory = null;
    selectedFile = null;
    listing.inert = false;
    if (!listing.hidden) {
        setBrowsing(false);
        explorer?.setFolder(null);
    }
    listing.hidden = true;
    main.classList.remove("folder-share");
    download.hidden = senderNote.hidden = true;
}

function closeSession() {
    const previous = folder;
    folder = null;
    session?.abort();
    session = null;
    previous?.close();
    clearListing();
}

function cancelTransfer() {
    active?.abort();
    destinationRequest?.reject(active?.signal.reason);
    active = null;
    picking = false;
    listing.inert = false;
    destinationRequest = null;
}

function releaseSave() {
    savedFile?.result.dispose({ afterDownload: handedToBrowser });
    savedFile = null;
    handedToBrowser = false;
    save.hidden = true;
    save.removeAttribute("href");
}

function clearTransferView() {
    showingOutcome = false;
    showFile(directory ? {name: directory.name, folder: true} : null);
    clearTransfers(details);
    downloadLabel.textContent = fileLabel;
    download.hidden = retry.hidden = senderNote.hidden = progress.hidden = true;
}

function stopPolling() {
    clearTimeout(pollTimer);
    polling = false;
}

function reset() {
    document.title = initialTitle;
    stopPolling();
    closeSession();
    cancelTransfer();
    releaseSave();
    clearTransferView();
}

function disconnected(peer) {
    if (folder !== peer) return;
    folder = session = null;
    const reason = peer.signal.reason;
    folderError = reason?.code === "idle" || reason?.code === "transfer" ? reason : { code: "unavailable" };
    const expired = reason?.code === "idle" && listing.hidden && selectedFile;
    clearListing();
    // The browser can return a picker result after disconnection. Once the peer
    // owns the transfer it must instead finish recovery or a verified commit.
    if (picking) cancelTransfer();
    if (active) return;
    if (reason?.code === "idle" && showingOutcome) {
        retry.hidden = false;
        return;
    }
    if (!savedFile) {
        clearTransferView();
        if (expired) showFile(expired);
    }
    showFailure(folderError);
}

function scheduleCheck() {
    if (folder) return;
    clearTimeout(pollTimer);
    polling = true;
    if (document.hidden) return;
    pollTimer = setTimeout(() => {
        checkDelay = Math.min(60_000, checkDelay * 2);
        check(true);
    }, checkDelay);
}

function waitForDestination(file, operation, sharedAt) {
    if (operation.signal.aborted) return Promise.reject(operation.signal.reason);
    checkDelay = firstCheckDelay;
    document.title = shareTitle(sharedAt) ?? initialTitle;
    showFile(file);
    senderNote.hidden = false;
    download.hidden = false;
    download.disabled = false;
    showStatus("Ready to download.");
    return new Promise((resolve, reject) => {
        destinationRequest = { file, resolve, reject, operation };
    });
}

function showProgress(file) {
    download.hidden = true;
    if (file.size === null) {
        progress.removeAttribute("value");
        progress.removeAttribute("max");
    } else {
        progress.max = Math.max(file.size, 1);
        progress.value = 0;
    }
    progress.hidden = false;
}

download.addEventListener("click", async () => {
    if (directory) {
        openDownload(selectedFile);
        return;
    }
    const request = destinationRequest;
    if (!request || download.disabled) return;
    download.disabled = true;
    const { file, operation } = request;
    try {
        const destination = await openDestination(file, { signal: operation.signal });
        if (destinationRequest !== request) {
            await destination.abort();
            return;
        }
        destinationRequest = null;
        showProgress(file);
        showStatus("Downloading…");
        request.resolve(destination);
    } catch (error) {
        if (destinationRequest !== request) return;
        if (error.name === "AbortError") {
            download.disabled = false;
            return;
        }
        destinationRequest = null;
        request.reject(error);
    }
});

function showFailure(error, transferError = error) {
    // A file channel can close while the share remains open for browsing.
    if (folderLink && !folder && error.code === "route-lost") error = { code: "unavailable" };
    if (["unavailable", "busy", "network"].includes(error.code)) scheduleCheck();
    if (savedFile) {
        folderError = error;
        showStatus("Ready to save.");
        return;
    }
    retry.hidden = false;
    // An idle slot was deliberately given to another guest. Rejoin only on request.
    if (error.code === "idle") {
        showStatus("Download request expired.");
        return;
    }
    // Recovery can retire the browsing connection before the destination fails.
    // Rejoin that folder on schedule, but report the actual storage problem.
    switch (transferError.name) {
        case "QuotaExceededError":
            showStatus("There isn’t enough space to save this file.", "Free up space and try again.");
            return;
        case "NotAllowedError":
            showStatus("Couldn’t write to the destination.", "Choose another location or allow file access.");
            return;
        case "NotSupportedError":
            showStatus("This browser can’t save the file here.", "Open the link in a browser with file storage available.");
            return;
    }
    switch (error.code) {
        case "unavailable":
            showStatus("This share is unavailable.", "The sender may be offline or the sharing tab may be closed.");
            break;
        case "busy":
            showStatus("The sender is busy.");
            break;
        case "network":
            showStatus("Couldn’t reach dropem.now.", "Check your connection.");
            break;
        case "direct":
            showStatus("Couldn’t connect to the sender.", "Try another network.");
            break;
        case "explorer":
            showStatus("File sharing is unavailable in this browser.");
            break;
        default:
            showStatus("The transfer was interrupted.", "Check that the sender is still sharing and try again.");
    }
}

async function receive(entry) {
    // Replace the selection preview once per download. Keep the local name
    // through recovery while validating the sender's fixed archive descriptor.
    const archive = entry?.ids ? archiveDestination() : null;
    const quick = entry && listing.hidden;
    stopPolling();
    clearTransferView();
    const peer = folder;
    const operation = new AbortController();
    active = operation;
    let prepared;
    let recovering = false;
    let recoveryTimer;
    function showReceived(bytes, total) {
        // Keep the final compressed size through reconnects, even when a
        // recovery checkpoint reports only the bytes written so far.
        if (archive && archive.size === null) {
            if (total == null) {
                if (bytes > 0) showFile({ name: archive.name, size: bytes });
                return;
            }
            archive.size = total;
            showFile(archive);
            progress.max = Math.max(total, 1);
        }
        progress.value = bytes;
    }

    function resumed() {
        if (active !== operation || !recovering) return;
        recovering = false;
        clearInterval(recoveryTimer);
        showStatus("Downloading…");
    }
    try {
        const expected = archive ? archiveInfo : entry && fileInfo(entry);
        if (entry) {
            // Until the peer accepts this selection, another listing could retire its IDs.
            listing.inert = true;
            picking = true;
            const target = archive ?? expected;
            showEntry(entry, archive);
            senderNote.hidden = false;
            showProgress(target);
            showStatus("Ready to download.");
            try {
                prepared = await openDestination(target, { signal: operation.signal });
            } catch (error) {
                if (error.name !== "AbortError") throw error;
                if (active === operation) {
                    cancelTransfer();
                    presentSelection();
                }
                return;
            }
            if (active !== operation) return;
            picking = false;
            showStatus("Connecting to the sender…");
        }
        const options = {
            signal: operation.signal,
            onFile(file, sharedAt) {
                if (!entry) return waitForDestination(file, operation, sharedAt);
                operation.signal.throwIfAborted();
                if (expected.name !== file.name || expected.size !== file.size)
                    throw new Error("The shared file has changed.");
                const destination = prepared;
                prepared = null;
                listing.inert = false;
                showStatus("Downloading…");
                refreshRoot();
                return destination;
            },
            onRecovering(checkpoint) {
                if (active !== operation) return;
                recovering = true;
                showStatus("Reconnecting…");
                clearInterval(recoveryTimer);
                if (checkpoint) {
                    const { started, received = progress.value } = checkpoint;
                    showReceived(received);
                    if (details && Number.isFinite(started)) {
                        const tick = () => {
                            if (active !== operation) { clearInterval(recoveryTimer); return; }
                            showTransfer(details, { elapsed: performance.now() - started, bytes: received }, false);
                        };
                        tick();
                        recoveryTimer = setInterval(tick, 500);
                    }
                }
            },
            onResumed: resumed,
            onProgress(bytes, total) {
                if (active !== operation) return;
                resumed();
                showReceived(bytes, total);
            },
            onTransfer: (details || archive) && (report => {
                if (active !== operation) return;
                if (report.complete) {
                    resumed();
                    if (archive) showReceived(report.bytes, report.bytes);
                }
                if (details && !recovering) showTransfer(details, report, false);
            })
        };
        const result = entry
            ? await peer.download(entry.ids ?? entry.id, options)
            : await receiveShare(invitation, { ...options, relay: true });
        if (active !== operation) {
            await result?.dispose();
            return;
        }
        active = null;
        progress.hidden = true;
        senderNote.hidden = true;
        if (result) {
            savedFile = { result, entry };
            save.href = result.url;
            save.download = result.name;
            save.hidden = false;
            showStatus("Ready to save.");
        } else if (directory && selectedFile !== entry && (!quick || selectedFile)) {
            presentSelection();
        } else {
            showingOutcome = true;
            showStatus("File saved.");
        }
        if (folderError?.code === "unavailable") scheduleCheck();
        else if (folderError && !savedFile) retry.hidden = false;
    } catch (error) {
        if (active !== operation) return;
        const waitingFile = destinationRequest?.file;
        cancelTransfer();
        clearTransferView();
        if (error.code === "idle" && waitingFile) showFile(waitingFile);
        showingOutcome = true;
        showFailure(folderError ?? error, error);
    } finally {
        clearInterval(recoveryTimer);
        refreshRoot();
        // Until onFile accepts the offer the transfer cannot clean up the writer.
        if (prepared) await prepared.abort().catch(() => {});
    }
}

async function readRoot(peer, signal) {
    const page = await peer.list(rootLocation, signal);
    if (peer !== folder) return;
    // Keep a lone file one click away. The browsing peer stays connected so
    // the same invitation can grow into a collection without a new join.
    const quick = page.rootCount === 1 && typeof page.entries[0]?.id === "number";
    if (quick) {
        if (!installListing(peer, page)) return;
        selectedFile = directory.entries[0];
    } else {
        const createExplorer = await (explorerLoad ??= loadExplorer());
        if (peer !== folder || deferRoot(page)) return;
        main.classList.add("folder-share");
        listing.hidden = false;
        try {
            explorer ??= createExplorer(explorerScreen, {
                requestPage, requestFolders, requestThumbnail, openFile, selectionChanged, downloadAction
            });
            if (!installListing(peer, page)) return;
        } catch (error) {
            explorer?.setFolder(null);
            main.classList.remove("folder-share");
            listing.hidden = true;
            console.debug("Folder explorer initialization failed", error);
            throw failure("explorer");
        }
        selectedFile = null;
        setBrowsing(true);
    }
    folderError = null;
    if (savedFile) showStatus("Ready to save.");
    // A passive refresh can finish after the download succeeded or failed.
    else if (!showingOutcome) presentSelection();
}

async function refreshRoot() {
    // Until onFile the picker still owns its destination and the selected
    // IDs must stay valid. A pinned byte stream is independent of navigation.
    if (!pendingRootCount || !directory || listing.inert || (listing.hidden && pageRequest)) return;
    const count = pendingRootCount;
    pendingRootCount = 0;
    // Nested pages have no root count, but their navigation tree still tracks additions.
    if (directory.rootCount !== undefined && count <= directory.rootCount) return;
    if (!listing.hidden) return explorer.refreshRoot();

    const peer = folder;
    const operation = new AbortController();
    pageRequest = operation;
    try {
        await readRoot(peer, operation.signal);
    } catch (error) {
        if (peer !== folder) return;
        if (active) folderError = error;
        else if (showingOutcome) retry.hidden = false;
        else showFailure(error);
    } finally {
        if (pageRequest === operation) {
            pageRequest = null;
            refreshRoot();
        }
    }
}

async function browseFolder(operation) {
    const peer = await openFolder(invitation, {
        signal: operation.signal, relay: true,
        onRootChange(count) {
            if (session !== operation) return;
            pendingRootCount = count;
            refreshRoot();
        }
    });
    if (session !== operation) {
        peer.close();
        return;
    }
    folder = peer;
    if (peer.signal.aborted) return disconnected(peer);
    peer.signal.addEventListener("abort", () => disconnected(peer), { once: true });
    await readRoot(peer, operation.signal);
    if (peer === folder) {
        checkDelay = firstCheckDelay;
        refreshRoot();
    }
}

async function check(background = false) {
    if (!background) checkDelay = firstCheckDelay;
    stopPolling();
    closeSession();
    folderError = null;
    if (!savedFile) clearTransferView();
    if (!invitation || (filesOnly && folderLink)) {
        showStatus("This link is incomplete.", "Ask the sender to copy the full share link again.");
        return;
    }
    if (!window.isSecureContext || !window.RTCPeerConnection) {
        showStatus("File sharing is unavailable in this browser.");
        return;
    }
    if (!background && !savedFile) {
        showStatus(folderLink ? "Opening the shared folder…" : "Connecting to the sender…");
    }
    const operation = new AbortController();
    session = operation;
    try {
        // Join also reports an unavailable or busy share. A separate lookup
        // would open another socket and repeat the same availability check.
        if (folderLink) await browseFolder(operation);
        else await receive(null);
    } catch (error) {
        if (session !== operation) return;
        closeSession();
        showFailure(error);
    }
}

// The browser may still be reading its local file when the recipient closes the tab.
for (const event of ["click", "auxclick", "contextmenu"]) {
    save.addEventListener(event, () => { handedToBrowser = true; });
}
save.addEventListener("click", event => {
    const pending = savedFile;
    // Keep the link intact through the browser's default download action.
    setTimeout(() => {
        if (!pending || savedFile !== pending || event.defaultPrevented) return;
        if (!folderLink) return showStatus(downloadStarted);
        releaseSave();
        if (directory) presentSelection(pending.entry);
        else {
            showStatus(downloadStarted);
            retry.hidden = !folderError;
        }
    }, 0);
});
retry.addEventListener("click", () => check());
document.addEventListener("visibilitychange", () => {
    if (!polling) return;
    clearTimeout(pollTimer);
    if (!document.hidden) check(true);
});
window.addEventListener("pagehide", reset);
window.addEventListener("pageshow", event => { if (event.persisted) check(); });
window.addEventListener("hashchange", () => {
    reset();
    invitation = readInvitation();
    folderLink = isFolderInvitation();
    check();
});
check();
