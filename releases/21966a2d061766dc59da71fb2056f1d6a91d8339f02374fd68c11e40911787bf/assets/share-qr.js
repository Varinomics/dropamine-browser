import qrcode from "./qr-code.js";

export function drawShareQr(canvas, url) {
    // Keep the entire serialized link, including the private invitation fragment.
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();

    const cell = 3;
    const border = 4 * cell;
    const size = qr.getModuleCount() * cell + 2 * border;
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable.");
    context.fillStyle = "white";
    context.fillRect(0, 0, size, size);
    context.save();
    context.translate(border, border);
    qr.renderTo2dContext(context, cell);
    context.restore();
}
