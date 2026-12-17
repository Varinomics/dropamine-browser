import { createSender } from "./peer.js";
import { folderFromDirectory } from "./folder.js";
import { formatSize, showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const filesOnly = document.documentElement?.hasAttribute("data-files-only");
const fileInput = byId("file-input");
const choose = byId("choose-file");
const chooseFolder = byId("choose-folder");
chooseFolder.hidden = filesOnly || typeof window.showDirectoryPicker !== "function";
byId("choose-or").hidden = chooseFolder.hidden;
const dropZone = byId("drop-zone");
const link = byId("share-link");
const copy = byId("copy-link");
const qr = byId("share-qr");
const downloads = byId("transfer-details");
const copyHelp = ["Copy the selected link."];
let qrRequest = { url: "" };
let share;
let notice;
let choosing;

function showCopied(copied) {
    copy.toggleAttribute("data-copied", copied);
    copy.setAttribute("aria-label", copied ? "Copied" : "Copy link");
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

function display() {
    const url = share?.url ?? "";
    const sharing = !!share?.sharing && !!url;
    byId("share-info").hidden = !share;
    showFile(share?.file);
    const action = share ? "Choose another" : "Choose a";
    byId("choose-action").textContent = action;
    choose.setAttribute("aria-label", action + " file");
    chooseFolder.setAttribute("aria-label", action + " folder");
    byId("share-controls").hidden = !url;
    link.value = sharing ? url : "";
    link.placeholder = sharing ? "" : url;
    link.disabled = !sharing;
    copy.disabled = !sharing;
    showQr(link.value);
    if (!sharing) showCopied(false);
    const connecting = !!share && !sharing;
    byId("sharing-row").hidden = !connecting && !notice;
    byId("sender-note").hidden = !sharing;

    if (notice) showStatus(...notice);
    else if (connecting) showStatus(share.wasSharing ? "Reconnecting to dropem.now…" : "Connecting…");
}

function retireShare() {
    choosing = null;
    const previous = share;
    share = null;
    showQr("");
    previous?.life.abort();
    notice = null;
    clearTransfers(downloads);
    showCopied(false);
}

async function startSharing(file) {
    retireShare();
    const selection = { file, life: new AbortController() };
    share = selection;
    display();

    if (!window.isSecureContext || !window.RTCPeerConnection) {
        notice = ["File sharing is unavailable in this browser."];
        display();
        return;
    }

    try {
        selection.url = await createSender(file, {
            signal: selection.life.signal,
            folder: file.folder === true,
            onSharing(sharing) {
                if (share !== selection) return;
                selection.sharing = sharing;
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
        notice = ["Couldn’t open this share.", "Choose it again to retry."];
    }
    if (share === selection) display();
}

async function chooseSource(open, dropped = false) {
    // A cancelled picker or a folder dropped on a files-only page must
    // leave the current share alone. A handle can reveal its kind asynchronously.
    if (dropped && !filesOnly) {
        retireShare();
        display();
    }
    const request = {};
    choosing = request;
    try {
        const source = await open();
        if (choosing !== request) return;
        if (source.kind === "file") {
            const file = await source.getFile();
            if (choosing === request) startSharing(file);
        } else if (!filesOnly) {
            startSharing(folderFromDirectory(source));
        }
    } catch (error) {
        if (choosing !== request || (!dropped && error.name === "AbortError")) return;
        retireShare();
        notice = ["Couldn’t open this share."];
        display();
    } finally {
        if (choosing === request) choosing = null;
    }
}

choose.addEventListener("click", () => fileInput.click());
if (!chooseFolder.hidden) {
    chooseFolder.addEventListener("click", () => {
        chooseSource(() => window.showDirectoryPicker({mode: "read"}));
    });
}
fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (file) startSharing(file);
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
    const entries = Array.from(items).filter(item => item.kind === "file");
    if (entries.length > 1 || files.length > 1) {
        choosing = null;
        notice = [filesOnly ? "Choose one file at a time." : "Choose one file or folder at a time."];
        display();
        return;
    }
    // Capture the entry or request its handle within the drop event. A
    // directory may also appear in files as a zero-byte File.
    const item = entries[0];
    const entry = item?.webkitGetAsEntry?.();
    if (entry?.isDirectory) chooseSource(() => entry, true);
    else if (!entry && item?.getAsFileSystemHandle) chooseSource(() => item.getAsFileSystemHandle(), true);
    else if (files.length === 1) startSharing(files[0]);
});

copy.addEventListener("click", async () => {
    if (copy.disabled) return;
    const value = link.value;
    try {
        await navigator.clipboard.writeText(value);
        if (copy.disabled || value !== link.value) return;
        showCopied(true);
        if (notice === copyHelp) {
            notice = null;
            display();
        }
    } catch {
        if (copy.disabled || value !== link.value) return;
        notice = copyHelp;
        display();
        link.focus();
        link.select();
    }
});

window.addEventListener("pagehide", retireShare);
window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    clearTransfers(downloads);
    display();
});
display();
