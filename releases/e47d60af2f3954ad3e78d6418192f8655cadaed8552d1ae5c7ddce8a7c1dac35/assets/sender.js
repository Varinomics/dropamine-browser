import { createSender } from "./peer.js";
import { formatSize, showFile, showStatus } from "./file-view.js";
import { clearTransfers, showTransfer } from "./transfer-details.js";

const byId = id => document.getElementById(id);
const fileInput = byId("file-input");
const choose = byId("choose-file");
const dropZone = byId("drop-zone");
const link = byId("share-link");
const copy = byId("copy-link");
const downloads = byId("transfer-details");
const copyHelp = ["Copy the selected link."];
let share;
let notice;

function showCopied(copied) {
    copy.toggleAttribute("data-copied", copied);
    copy.setAttribute("aria-label", copied ? "Copied" : "Copy link");
}

function display() {
    const url = share?.url ?? "";
    const sharing = !!share?.sharing;
    showFile(share?.file);
    choose.textContent = share ? "Choose another file" : "Choose a file";
    byId("share-controls").hidden = !url;
    link.value = sharing ? url : "";
    link.placeholder = sharing ? "" : url;
    link.disabled = !sharing;
    copy.disabled = !sharing;
    if (!sharing) showCopied(false);
    const connecting = !!share && !sharing;
    byId("sharing-row").hidden = !connecting && !notice;
    byId("sender-note").hidden = !sharing;

    if (notice) showStatus(...notice);
    else if (connecting) showStatus(share.wasSharing ? "Reconnecting to Dropamine…" : "Connecting…");
}

async function startSharing(file) {
    const previous = share;
    const selection = { file, life: new AbortController() };
    share = selection;
    previous?.life.abort();
    notice = null;
    clearTransfers(downloads);
    showCopied(false);
    display();

    if (!window.isSecureContext || !window.RTCPeerConnection) {
        notice = ["File sharing is unavailable in this browser."];
        display();
        return;
    }

    try {
        selection.url = await createSender(file, {
            signal: selection.life.signal,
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
        notice = ["Couldn’t open this share.", "Choose the file again to retry."];
    }
    if (share === selection) display();
}

choose.addEventListener("click", () => fileInput.click());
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
    if (files.length === 1) {
        const item = [...items].find(entry => entry.kind === "file");
        if (!item?.webkitGetAsEntry?.()?.isDirectory) startSharing(files[0]);
    } else if (files.length > 1) {
        notice = ["Choose one file at a time."];
        display();
    }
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

window.addEventListener("pagehide", () => {
    const previous = share;
    share = null;
    previous?.life.abort();
    notice = null;
});
window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    clearTransfers(downloads);
    display();
});
display();
