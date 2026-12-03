import { readInvitation } from './peer.js';
import { readBookmark } from './share-bookmark.js';

// Following another invitation in this document can switch its role. Start with
// fresh markup and release the old sender's lock through its pagehide handler.
window.addEventListener('hashchange', event => {
    event.stopImmediatePropagation();
    location.reload();
});

async function openShare() {
    const id = readInvitation();
    const bookmark = id ? await readBookmark(id).catch(() => null) : null;
    if (!bookmark) {
        await import('./receiver.js');
        return;
    }

    // Both roles use the same public URL. Use the existing sender page for a
    // locally owned bookmark so its controls and labels have a single source.
    const response = await fetch('/');
    if (!response.ok) throw new Error('Sender page unavailable');
    const senderPage = new DOMParser().parseFromString(await response.text(), 'text/html');
    const main = senderPage.querySelector('main');
    if (!main?.querySelector('#choose-file')) throw new Error('Sender page unavailable');
    document.title = senderPage.title;
    document.querySelector('main').replaceWith(document.importNode(main, true));
    const { startSender } = await import('./sender.js');
    await startSender(bookmark);
}

openShare().catch(() => {
    document.getElementById('status-heading').textContent = 'Couldn’t open this share.';
    const row = document.getElementById('sharing-row');
    if (row) row.hidden = false;
    const retry = document.getElementById('retry-button');
    if (retry) {
        retry.hidden = false;
        retry.addEventListener('click', () => location.reload(), { once: true });
    }
});
