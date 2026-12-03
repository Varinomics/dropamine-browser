import { lookupShare, readInvitation, receiveShare } from "./peer.js";
import { openDestination } from "./save.js";
import { showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const form = byId("password-group");
const password = byId("share-password");
const download = byId("download-button");
const save = byId("save-file");
const retry = byId("retry-button");
const progress = byId("download-progress");
const senderNote = byId("sender-note");
const details = byId("transfer-details");

let invitation = readInvitation();
let relayAvailable = false;
let active = null;
let destinationRequest = null;
let savedFile = null;
let handedToBrowser = false;
let pollTimer;
let polling = false;

function reset() {
    clearTimeout(pollTimer);
    polling = false;
    active?.abort();
    destinationRequest?.reject(active?.signal.reason);
    active = null;
    destinationRequest = null;
    savedFile?.dispose({ afterDownload: handedToBrowser });
    savedFile = null;
    handedToBrowser = false;
    save.removeAttribute("href");
    showFile(null);
    clearTransfers(details);
    password.value = "";
    password.removeAttribute("aria-invalid");
    form.hidden = download.hidden = retry.hidden = save.hidden = senderNote.hidden = progress.hidden = true;
}

function scheduleCheck() {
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

download.addEventListener("click", async () => {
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
        download.hidden = true;
        progress.max = Math.max(file.size, 1);
        progress.value = 0;
        progress.hidden = false;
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

function askPassword(invalid = false) {
    showStatus(invalid ? "That password wasn’t accepted." : "Password required.");
    password.setAttribute("aria-invalid", String(invalid));
    form.hidden = false;
    if (invalid) password.focus();
}

function showFailure(error) {
    if (error.code === "password") {
        askPassword(true);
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
            showStatus("This share is unavailable.", "The sender may be offline or may have turned sharing off.");
            scheduleCheck();
            break;
        case "busy":
            showStatus("The sender is busy.");
            scheduleCheck();
            break;
        case "network":
            showStatus("Couldn’t reach Dropamine.", "Check your connection.");
            scheduleCheck();
            break;
        case "direct":
            showStatus("Couldn’t connect to the sender.", "Try another network.");
            break;
        default:
            showStatus("The transfer was interrupted.", "Check that the sender is still sharing and try again.");
    }
}

async function receive(secret) {
    reset();
    const operation = new AbortController();
    active = operation;
    let recovering = false;
    let recoveryTimer;
    function resumed() {
        if (active !== operation || !recovering) return;
        recovering = false;
        clearInterval(recoveryTimer);
        showStatus("Downloading…");
    }
    showStatus("Connecting to the sender…");
    try {
        const result = await receiveShare(invitation, secret, {
            signal: operation.signal,
            relay: relayAvailable,
            onFile: file => waitForDestination(file, operation),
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
        });
        if (active !== operation) {
            await result?.dispose();
            return;
        }
        progress.hidden = true;
        senderNote.hidden = true;
        if (result) {
            savedFile = result;
            save.href = result.url;
            save.download = result.name;
            save.hidden = false;
            showStatus("Ready to save.");
        } else {
            showStatus("File saved.");
        }
    } catch (error) {
        if (active !== operation) return;
        const waitingFile = destinationRequest?.file;
        reset();
        if (error.code === "idle" && waitingFile) showFile(waitingFile);
        showFailure(error);
    } finally {
        clearInterval(recoveryTimer);
    }
}

async function check() {
    const backgroundCheck = polling;
    relayAvailable = false;
    reset();
    if (!invitation) {
        showStatus("This link is incomplete.", "Ask the sender to copy the full share link again.");
        return;
    }
    if (!window.isSecureContext || !window.RTCPeerConnection) {
        showStatus("File sharing is unavailable in this browser.");
        return;
    }
    if (!backgroundCheck) showStatus("Checking this share…");
    const operation = new AbortController();
    active = operation;
    try {
        const state = await lookupShare(invitation, { signal: operation.signal });
        if (active !== operation) return;
        relayAvailable = state.relay === true;
        if (!state.on) showFailure({ code: "unavailable" });
        else if (state.protected) askPassword();
        else await receive("");
    } catch (error) {
        if (active === operation) showFailure(error);
    }
}

form.addEventListener("submit", event => {
    event.preventDefault();
    if (password.value && !form.hidden) receive(password.value);
});
password.addEventListener("input", () => password.removeAttribute("aria-invalid"));
// The browser may still be reading its local file when the recipient closes the tab.
for (const event of ["click", "auxclick", "contextmenu"]) {
    save.addEventListener(event, () => { handedToBrowser = true; });
}
retry.addEventListener("click", check);
document.addEventListener("visibilitychange", () => {
    if (!polling) return;
    clearTimeout(pollTimer);
    if (!document.hidden) check();
});
window.addEventListener("pagehide", reset);
window.addEventListener("pageshow", event => { if (event.persisted) check(); });
window.addEventListener("hashchange", () => {
    invitation = readInvitation();
    check();
});
check();
