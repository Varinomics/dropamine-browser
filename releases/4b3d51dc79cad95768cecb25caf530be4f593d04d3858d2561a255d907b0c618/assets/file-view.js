const name = document.getElementById("file-name");
const size = document.getElementById("file-size");
const summary = document.getElementById("file-summary");
const heading = document.getElementById("status-heading");
const detail = document.getElementById("status-detail");

const units = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB"];
const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function formatSize(bytes) {
    if (bytes === 1) return "1 byte";
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        ++unit;
    }
    return format.format(value) + " " + units[unit];
}

export function showFile(file) {
    name.textContent = file?.name ?? "";
    size.textContent = file?.folder ? "Folder" : file?.size != null ? formatSize(file.size) : "";
    size.title = file?.size != null ? file.size.toLocaleString() + " bytes" : "";
    summary.hidden = !file;
}

export function showStatus(title, message = "") {
    if (heading.textContent !== title) heading.textContent = title;
    if (detail.textContent !== message) detail.textContent = message;
    detail.hidden = !message;
}
