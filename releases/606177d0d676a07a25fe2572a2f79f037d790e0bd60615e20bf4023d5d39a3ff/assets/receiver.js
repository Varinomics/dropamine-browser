import { isFolderInvitation, lookupShare, openFolder, readInvitation, receiveShare } from "./peer.js";
import { openDestination } from "./save.js";
import { rootLocation } from "./folder.js";
import { fileInfo } from "./transfer.js";
import { showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const filesOnly = document.documentElement?.hasAttribute("data-files-only");
const download = byId("download-button");
const save = byId("save-file");
const retry = byId("retry-button");
const progress = byId("download-progress");
const senderNote = byId("sender-note");
const listing = byId("folder-browser");
const explorerScreen = byId("explorer-screen");
const main = document.querySelector("main");
const details = byId("transfer-details");
const shareTitle = byId("share-title");
const initialTitle = document.title;

let invitation = readInvitation();
let folderLink = isFolderInvitation();
let session = null;
let folder = null;
let folderError = null;
let pageRequest = null;
let directory = null;
let selectedFile = null;
let explorer;
let explorerLoad;
let active = null;
let picking = false;
let destinationRequest = null;
let savedFile = null;
let handedToBrowser = false;
let pollTimer;
let polling = false;

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.onload = resolve;
        script.onerror = reject;
        document.head.append(script);
    });
}

async function loadExplorer() {
    if (!window.qtLoad) await loadScript("/explorer/qtloader.js");
    if (!window.createQtAppInstance) await loadScript("/explorer/dropamine_explorer.js");
    let instance;
    let exit;
    await window.qtLoad({
        requestPage,
        openFile,
        selectionChanged,
        locateFile: filename => "/explorer/" + filename,
        qt: {
            containerElements: [explorerScreen],
            onExit: result => { exit = result; },
            // app.exec() can unwind through qtLoad before it returns the module.
            async entryFunction(config) {
                instance = await window.createQtAppInstance(config);
                return instance;
            }
        }
    });
    if (exit) throw new Error(exit.text || "Explorer exited during startup.");
    return instance;
}

function setBrowsing(browsing) {
    shareTitle.hidden = browsing;
    shareTitle.parentElement.setAttribute("aria-labelledby", browsing ? "file-name" : shareTitle.id);
    document.title = browsing ? "dropem.now | Varinomics" : initialTitle;
}

function showEntry(entry) {
    const path = directory.breadcrumbs.slice(1).map(crumb => crumb.name);
    path.push(entry.name);
    showFile({ name: path.join(" / "), size: entry.size });
}

function presentSelection() {
    // Keep an active download or a verified file awaiting Save visible across navigation.
    if (!directory || active || savedFile) return;
    clearTransferView();
    senderNote.hidden = false;
    if (selectedFile) {
        showEntry(selectedFile);
        download.hidden = download.disabled = false;
        showStatus("Ready to download.");
    } else {
        showStatus("Choose a file to download.");
    }
}

function selectionChanged(id) {
    if (!directory || pageRequest) return;
    const entry = id === null ? null : directory.entries.find(item => item.id === id);
    if (selectedFile === entry) return;
    selectedFile = entry;
    presentSelection();
}

function openFile(id) {
    if (!directory || pageRequest || active) return;
    if (savedFile) {
        save.focus();
        return;
    }
    const entry = directory.entries.find(item => item.id === id);
    if (entry) void receive(entry);
}

function acceptPage(peer, page) {
    // Keep the previous file IDs valid until the explorer commits the new list.
    if (peer !== folder) return false;
    if (!peer.accept(page)) {
        peer.close();
        return false;
    }
    directory = page;
    return true;
}

async function requestPage(request, location) {
    const peer = folder;
    if (!peer) return;
    pageRequest?.abort();
    const operation = new AbortController();
    pageRequest = operation;
    selectedFile = null;
    presentSelection();
    try {
        const page = await peer.list(location, operation.signal);
        if (pageRequest !== operation) return;
        if (explorer.pageReady(request, page)) acceptPage(peer, page);
    } catch {
        if (pageRequest !== operation) return;
        explorer.pageError(request);
    } finally {
        if (pageRequest === operation) pageRequest = null;
    }
}

function clearListing() {
    pageRequest?.abort();
    pageRequest = null;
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
    savedFile?.dispose({ afterDownload: handedToBrowser });
    savedFile = null;
    handedToBrowser = false;
    save.hidden = true;
    save.removeAttribute("href");
}

function clearTransferView() {
    showFile(directory ? {name: directory.name, folder: true} : null);
    clearTransfers(details);
    download.hidden = retry.hidden = senderNote.hidden = progress.hidden = true;
}

function stopPolling() {
    clearTimeout(pollTimer);
    polling = false;
}

function reset() {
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
    clearListing();
    // The browser can return a picker result after disconnection. Once the peer
    // owns the transfer it must instead finish recovery or a verified commit.
    if (picking) cancelTransfer();
    if (active) return;
    if (!savedFile) clearTransferView();
    showFailure(folderError);
}

function scheduleCheck() {
    if (folder) return;
    clearTimeout(pollTimer);
    polling = true;
    if (!document.hidden) pollTimer = setTimeout(check, 5000);
}

function waitForDestination(file, operation) {
    if (operation.signal.aborted) return Promise.reject(operation.signal.reason);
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
    progress.max = Math.max(file.size, 1);
    progress.value = 0;
    progress.hidden = false;
}

download.addEventListener("click", async () => {
    if (directory) {
        if (selectedFile) openFile(selectedFile.id);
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

function showFailure(error) {
    // An idle slot was deliberately given to another guest. Rejoin only on request.
    if (folderLink && error.code === "route-lost") error = { code: "unavailable" };
    if (["unavailable", "busy", "network"].includes(error.code)) scheduleCheck();
    if (savedFile) {
        folderError = error;
        showStatus("Ready to save.");
        return;
    }
    retry.hidden = false;
    if (error.code === "idle") {
        showStatus("Download request expired.");
        return;
    }
    switch (error.name) {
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
        default:
            showStatus("The transfer was interrupted.", "Check that the sender is still sharing and try again.");
    }
}

async function receive(entry, relay = false) {
    stopPolling();
    clearTransferView();
    const peer = folder;
    const operation = new AbortController();
    active = operation;
    let prepared;
    let recovering = false;
    let recoveryTimer;
    function resumed() {
        if (active !== operation || !recovering) return;
        recovering = false;
        clearInterval(recoveryTimer);
        showStatus("Downloading…");
    }
    try {
        const expected = entry && fileInfo(entry);
        if (entry) {
            // Until the peer accepts this file, another listing could retire its ID.
            listing.inert = true;
            picking = true;
            showEntry(entry);
            senderNote.hidden = false;
            showProgress(entry);
            showStatus("Ready to download.");
            try {
                prepared = await openDestination(expected, { signal: operation.signal });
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
        }
        showStatus("Connecting to the sender…");
        const options = {
            signal: operation.signal,
            onFile(file) {
                if (!entry) return waitForDestination(file, operation);
                operation.signal.throwIfAborted();
                if (expected.name !== file.name || expected.size !== file.size)
                    throw new Error("The shared file has changed.");
                const destination = prepared;
                prepared = null;
                listing.inert = false;
                showStatus("Downloading…");
                return destination;
            },
            onRecovering(checkpoint) {
                if (active !== operation) return;
                recovering = true;
                showStatus("Reconnecting…");
                clearInterval(recoveryTimer);
                if (checkpoint) {
                    const { started, received = progress.value } = checkpoint;
                    progress.value = received;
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
            onProgress(bytes) {
                if (active !== operation) return;
                resumed();
                progress.value = bytes;
            },
            onTransfer: details && (report => {
                if (active !== operation) return;
                if (report.complete) resumed();
                if (!recovering) showTransfer(details, report, false);
            })
        };
        const result = entry
            ? await peer.download(entry.id, options)
            : await receiveShare(invitation, { ...options, relay });
        if (active !== operation) {
            await result?.dispose();
            return;
        }
        active = null;
        progress.hidden = true;
        senderNote.hidden = true;
        if (result) {
            savedFile = result;
            save.href = result.url;
            save.download = result.name;
            save.hidden = false;
            showStatus("Ready to save.");
        } else if (directory && selectedFile !== entry) {
            presentSelection();
        } else {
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
        showFailure(folderError ?? error);
    } finally {
        clearInterval(recoveryTimer);
        // Until onFile accepts the offer the transfer cannot clean up the writer.
        if (prepared) await prepared.abort().catch(() => {});
    }
}

async function browseFolder(operation, relay) {
    if (!savedFile) showStatus("Opening the shared folder…");
    const peer = await openFolder(invitation, { signal: operation.signal, relay });
    if (session !== operation) {
        peer.close();
        return;
    }
    folder = peer;
    if (peer.signal.aborted) return disconnected(peer);
    peer.signal.addEventListener("abort", () => disconnected(peer), { once: true });

    const firstPage = await peer.list(rootLocation, operation.signal);
    if (peer !== folder) return;
    main.classList.add("folder-share");
    listing.hidden = false;
    if (!savedFile) showFile({name: firstPage.name, folder: true});
    try {
        explorerLoad ??= loadExplorer().catch(error => {
            explorerLoad = null;
            throw error;
        });
        explorer = await explorerLoad;
        if (peer !== folder) return;
        explorer.setFolder(firstPage);
        if (!acceptPage(peer, firstPage)) return;
        setBrowsing(true);
        explorer.qtResizeContainerElement(explorerScreen);
    } catch (error) {
        if (peer !== folder) return;
        console.debug("Folder explorer initialization failed", error);
        explorerLoad = explorer = null;
        closeSession();
        if (savedFile) return showFailure(error);
        clearTransferView();
        showStatus("File sharing is unavailable in this browser.");
        retry.hidden = false;
        return;
    }
    if (savedFile) showStatus("Ready to save.");
    else presentSelection();
}

async function check() {
    const backgroundCheck = polling;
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
    if (!backgroundCheck && !savedFile) showStatus("Checking this share…");
    const operation = new AbortController();
    session = operation;
    try {
        const state = await lookupShare(invitation, { signal: operation.signal });
        if (session !== operation) return;
        if (!state.on) showFailure({ code: "unavailable" });
        else if (folderLink) await browseFolder(operation, state.relay);
        else await receive(null, state.relay);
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
save.addEventListener("click", () => {
    if (!folderLink) return;
    const result = savedFile;
    // Keep the link intact through the browser's default download action.
    setTimeout(() => {
        if (savedFile !== result) return;
        releaseSave();
        if (directory) presentSelection();
        else if (folderError) {
            clearTransferView();
            showFailure(folderError);
        } else if (session) {
            clearTransferView();
            showStatus("Opening the shared folder…");
        } else check();
    }, 0);
});
retry.addEventListener("click", check);
document.addEventListener("visibilitychange", () => {
    if (!polling) return;
    clearTimeout(pollTimer);
    if (!document.hidden) check();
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
