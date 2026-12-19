import { formatAddress, resolveAddress, thumbnailCandidate } from "./folder.js";
import { createFolderTree } from "./folder-tree.js";
import { createThumbnailView } from "./thumbnail-view.js";

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "accent" });
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const units = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB"];
const fields = { name: "Name", modified: "Date modified", type: "Type", size: "Size" };

function formatSize(bytes) {
    if (bytes < 1024) return bytes === 1 ? "1 byte" : bytes + " bytes";
    let unit = 0;
    while (bytes >= 1024) {
        bytes /= 1024;
        ++unit;
    }
    return bytes.toFixed(2) + " " + units[unit];
}

function fileIcon(name, extension) {
    if (extension === "pdf") return "pdf";
    if (thumbnailCandidate(name) || extension === "svgz") return "image";
    if (/^(avi|m4v|mkv|mov|mp4|mpe?g|ogv|webm|wmv)$/.test(extension)) return "video";
    if (/^(aac|aiff?|flac|m4a|mid|midi|mp3|oga|ogg|opus|wav|wma)$/.test(extension)) return "audio";
    if (/^(c|cc|cpp|css|csv|h|hpp|html?|ini|java|js|log|md|mjs|py|sh|text|tsv|txt|xml|yaml|yml)$/.test(extension)) {
        return "document";
    }
    return "file";
}

function describe(entry) {
    const directory = entry.size === undefined;
    const dot       = entry.name.lastIndexOf(".");
    const suffix    = dot < 0 ? "" : entry.name.slice(dot + 1);
    return {
        ...entry, directory,
        icon: directory ? "folder" : fileIcon(entry.name, suffix.toLowerCase()),
        type: directory ? "File folder" : suffix ? suffix.toUpperCase() + " file" : "File",
        sizeText: directory ? "" : formatSize(entry.size),
        modifiedText: entry.modified === undefined ? "" : dates.format(entry.modified)
    };
}

function element(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
}

const div   = (name, ...children) => element("div", "ex-" + name, ...children);
const label = text => element("span", "", text);

function icon(name) {
    const glyph = element("span");
    glyph.dataset.icon = name;
    glyph.setAttribute("aria-hidden", "true");
    return glyph;
}

function button(name, action, glyph, caption = name) {
    const node = element("button");
    node.type = "button";
    node.setAttribute("aria-label", name);
    if (glyph) {
        node.dataset.glyph = glyph;
        node.append(icon(glyph));
    }
    if (caption) node.append(label(caption));
    else node.title = name;
    node.disabled = !action;
    node.onclick = action;
    return node;
}

function resizeGrip(start, reset) {
    const grip = element("span", "ex-grip");
    grip.onclick = event => event.stopPropagation();
    grip.ondblclick = reset;
    grip.onpointerdown = event => {
        if (event.button !== 0) return;
        event.preventDefault();
        const resize = start();
        grip.setPointerCapture(event.pointerId);
        grip.onpointermove = move => resize(move.clientX - event.clientX);
        grip.onlostpointercapture = () => { grip.onpointermove = null; };
    };
    return grip;
}

// A share owns its DOM, outstanding requests, event listeners and opaque locations.
export function createExplorer(container, callbacks) {
    let life, refresh;
    return {
        setFolder(page) {
            life?.abort();
            life = refresh = null;
            container.replaceChildren();
            if (!page) return;
            life = new AbortController();
            refresh = mount(container, callbacks, page, life.signal);
        },
        refreshRoot() { refresh?.(); }
    };
}

function mount(container, callbacks, firstPage, signal) {
    const { requestPage, requestFolders, requestThumbnail, selectionChanged, openFile, downloadAction } = callbacks;
    const thumbnails = createThumbnailView(requestThumbnail, signal);
    const history = [];
    let position  = -1;
    let page;
    let address;
    let request;
    // Only foreground navigation and the synchronous page swap block the current listing.
    let pending;
    let rootChanged = false;
    let rows = [];
    let selected = new Set();
    let current, anchor;
    let prefix = "", typedAt = 0;
    let sortField = "name", ascending = true;
    let icons = false, iconSize = 48;
    let compact = false, showHidden = true;
    let showPlaces;
    let autoFill = true;
    const widths = { name: 320, modified: 176, type: 142, size: 100 };

    const back    = button("Back",    () => visit(position - 1), "back", "");
    const forward = button("Forward", () => visit(position + 1), "forward", "");
    const up      = button("Up",      () => navigate(page.parent), "up", "");
    const refresh = button("Refresh", refreshListing, "refresh", "");
    const crumbs  = div("crumbs");
    const editor  = element("input");
    const bar     = div("address", crumbs, editor);
    editor.hidden = true;
    editor.setAttribute("aria-label", "Address");
    editor.autocomplete = "off";
    editor.autocapitalize = "off";
    editor.spellcheck = false;
    editor.onblur = () => {
        editor.hidden = true;
        crumbs.hidden = false;
        crumbs.scrollLeft = crumbs.scrollWidth;
    };
    bar.onclick = event => {
        if (editor.hidden && !event.target.closest("button")) editAddress();
    };
    bar.oncontextmenu = () => {
        if (editor.hidden) editAddress();
    };
    const filter  = element("input");
    filter.placeholder = "Filter this folder";
    filter.setAttribute("aria-label", filter.placeholder);
    filter.oninput = () => renderRows();
    const navigation = div("navigation", div("controls", back, forward, up, refresh),
        bar, div("filter", filter, icon("search")));

    const folders = createFolderTree(firstPage, {
        requestFolders, navigate, names, icon, signal, onError: () => { alert.hidden = false; }
    });
    const places = div("places", folders.tree, resizeGrip(() => {
        const start = places.offsetWidth;
        return delta => content.style.setProperty("--navigation-width", clamp(start + delta, 135, 340) + "px");
    }));
    const info   = div("info");
    const header = div("header");
    const items  = div("items");
    items.tabIndex = 0;
    items.setAttribute("role", "listbox");
    items.setAttribute("aria-multiselectable", "true");
    const empty   = div("empty");
    const table   = div("table", header, items);
    const listing = div("listing", table, empty);
    const content = div("content", places, listing, info);
    info.hidden = true;

    const alert = div("error", label("Cannot open that folder."), button("Dismiss error", () => {
        alert.hidden = true;
        focusItems();
    }, "close", ""));
    alert.hidden = true;

    const count = label(""), selectedCount = label(""), status = label("");
    const detailsView = button("Details view", () => setMode(false), "details", "");
    const iconsView   = button("Icons view",   () => setMode(true), "grid", "");
    const footer = div("footer", count, selectedCount, status, div("modes", detailsView, iconsView));
    const previous = button("Previous page", () => navigate(page.previous));
    const next     = button("Next page",     () => navigate(page.next));
    const number   = label("");
    const pager    = div("pager", previous, number, next);

    const pane = button("Details pane", toggleInfo, "pane", "Details");
    const sort = menuButton("Sort", "sort", sortOptions);
    const view = menuButton("View", "details", viewOptions);
    const toolbar = div("toolbar", sort, view, pane);
    const copyLabel = () => selected.size > 1 ? "Copy paths" : "Copy path";
    const copy = typeof navigator.clipboard?.writeText === "function" ? button(copyLabel(), () => {
        focusItems();
        void copyPaths();
    }, "copy", "") : null;
    if (copy) toolbar.prepend(copy, element("hr"));
    container.append(toolbar, navigation, content, alert, footer, pager);

    function focusItems() {
        items.focus({ preventScroll: true });
    }

    function editAddress() {
        if (editor.hidden) {
            editor.value = address;
            crumbs.hidden = true;
            editor.hidden = false;
            editor.focus();
        }
        editor.select();
    }

    function updateControls() {
        back.disabled     = !!pending || position < 1;
        forward.disabled  = !!pending || position + 1 >= history.length;
        up.disabled       = !!pending || !page.parent;
        refresh.disabled  = !!pending;
        previous.disabled = !!pending || !page.previous;
        next.disabled     = !!pending || !page.next;
        listing.setAttribute("aria-busy", String(!!pending));
        status.textContent = pending ? "Loading…" : "";
        empty.hidden = !!pending || rows.length > 0;
    }

    function visit(index) {
        navigate(history[index], index);
    }

    function refreshListing() {
        folders.refresh();
        navigate(page.location);
    }

    // An append must never supersede a guest's navigation, even while entering the root.
    function refreshRoot() {
        folders.refresh(true);
        if (request) rootChanged = true;
        else if (!page.parent) navigate(page.location, undefined, true);
    }

    async function navigate(location, index, refreshRootPage = false) {
        if (!location || signal.aborted) return;
        // If a manual request cancels an append and then fails, the old root is still visible.
        if (request?.refreshRootPage && location !== page.location) rootChanged = true;
        const operation = { location, index, refreshRootPage };
        request = operation;
        if (!refreshRootPage) {
            pending = operation;
            thumbnails.stop();
            closeMenu();
            finishBand();
            alert.hidden = true;
            selected.clear();
            updateSelection();
            updateControls();
        }
        try {
            await requestPage(location, replacement => {
                if (signal.aborted || request !== operation) return false;
                pending = operation;
                install(replacement, index, refreshRootPage);
                return true;
            }, refreshRootPage);
        } catch {
            if (!signal.aborted && request === operation) alert.hidden = false;
        } finally {
            if (!signal.aborted && request === operation) {
                request = pending = null;
                thumbnails.show(page, rows, items, icons ? iconSize : 0);
                updateControls();
                if (refreshRootPage) reportSelection();
                if (rootChanged) {
                    rootChanged = false;
                    refreshRoot();
                }
            }
        }
    }

    function install(replacement, index, refreshRootPage = false) {
        const changed = page?.location !== replacement.location;
        if (index !== undefined) position = index;
        else if (changed) {
            history.length = ++position;
            history.push(replacement.location);
        }
        page = replacement;
        address = formatAddress(page);
        if (changed) {
            filter.value = prefix = "";
            current = anchor = undefined;
            table.scrollTo(0, 0);
        }
        if (!refreshRootPage) {
            crumbs.replaceChildren(icon("folder"));
            for (const crumb of page.breadcrumbs) {
                const action = crumb === page.breadcrumbs.at(-1) ? editAddress : () => navigate(crumb.location);
                crumbs.append(button(crumb.name, action), icon("chevron"));
            }
            crumbs.scrollLeft = crumbs.scrollWidth;
        }
        folders.follow(page, refreshRootPage);
        number.textContent = "Page " + page.number;
        pager.hidden = !page.previous && !page.next;
        items.setAttribute("aria-label", page.breadcrumbs.at(-1).name);
        renderRows(changed);
        if (refreshRootPage) return;
        updateControls();
        // Toggling Hidden items refreshes the same page while View retains focus.
        if (changed || document.activeElement !== view) focusItems();
    }

    function compare(left, right) {
        if (left.id === right.id) return 0;
        if (left.directory !== right.directory) return left.directory ? -1 : 1;
        let result = 0;
        if (sortField === "modified" && left.modified !== right.modified) {
            // A missing date precedes valid dates in ascending order, including pre-epoch values.
            result = (left.modified ?? -Infinity) - (right.modified ?? -Infinity);
        }
        if (sortField === "size" && !left.directory) result = left.size - right.size;
        if (sortField === "type") result = names.compare(left.type, right.type);
        result ||= names.compare(left.name, right.name);
        result ||= String(left.id) < String(right.id) ? -1 : 1;
        return ascending ? result : -result;
    }

    function order(field, direction) {
        sortField = field;
        ascending = direction;
        updateHeaders();
        renderRows();
        if (selected.has(current)) revealCurrent();
    }

    function setMode(grid, size = iconSize) {
        const changed = grid !== icons;
        table.scrollTo(0, 0);
        icons = grid;
        iconSize = size;
        applyLayout();
        renderRows();
        if (selected.size) revealCurrent();
        if (changed && document.activeElement !== view) focusItems();
    }

    function toggleInfo() {
        info.hidden = !info.hidden;
        applyLayout();
        updateInfo();
    }

    const columns = {};
    for (const [field, title] of Object.entries(fields)) {
        const column = button(title, () => order(field, sortField !== field || !ascending));
        column.dataset.column = field;
        column.append(icon("down"), resizeGrip(() => {
            const start = column.offsetWidth;
            return delta => {
                if (autoFill) {
                    widths.name = columns.name.offsetWidth;
                    autoFill = false;
                }
                widths[field] = Math.max(80, start + delta);
                fitColumns();
            };
        }, () => {
            widths[field] = field === "name" ? 320 : 150;
            if (field === "name") autoFill = true;
            fitColumns();
        }));
        columns[field] = column;
        header.append(column);
    }

    function updateHeaders() {
        for (const [field, column] of Object.entries(columns)) {
            const arrow = column.querySelector("[data-icon]");
            arrow.hidden = field !== sortField;
            arrow.dataset.icon = ascending ? "up" : "down";
            column.setAttribute("aria-sort", arrow.hidden ? "none" : ascending ? "ascending" : "descending");
        }
    }

    function fitColumns() {
        const sizes = Object.keys(columns).filter(key => !columns[key].hidden).map(key => widths[key]);
        const total = () => sizes.reduce((sum, size) => sum + size, 0);
        if (autoFill) sizes[0] += Math.max(0, listing.clientWidth - total() - 14);
        listing.style.setProperty("--ex-columns", sizes.map(size => size + "px").join(" "));
        listing.style.setProperty("--ex-width", total() + "px");
    }

    function applyLayout() {
        const width = container.clientWidth;
        const stacked = width < 760;
        container.classList.toggle("stacked", stacked);
        pane.lastElementChild.hidden = width <= 750;
        places.hidden = !(showPlaces ?? !stacked);
        // A landscape phone can fit the tree but still lack room for four columns.
        container.classList.toggle("narrow", width < 960 && listing.clientWidth < 760);
        header.hidden = icons;
        listing.classList.toggle("details", !icons);
        listing.classList.toggle("icons", icons);
        listing.classList.toggle("compact", compact);
        listing.style.setProperty("--icon-size", iconSize + "px");
        pane.setAttribute("aria-pressed", String(!info.hidden));
        detailsView.setAttribute("aria-pressed", String(!icons));
        iconsView.setAttribute("aria-pressed", String(icons));
        view.dataset.glyph = view.firstElementChild.dataset.icon = icons ? "grid" : "details";
        fitColumns();
    }

    function entryNode(entry, index) {
        const node = div("entry");
        node.id = "ex-entry-" + index;
        node.dataset.index = index;
        node.setAttribute("role", "option");
        node.setAttribute("aria-label", entry.name);
        if (entry.name.startsWith(".")) node.classList.add("dim");
        const glyph = icon(entry.icon), title = label(entry.name);
        if (icons) node.append(glyph, title);
        else {
            for (const [field, column] of Object.entries(columns)) {
                if (column.hidden) continue;
                const cell = element("span");
                cell.dataset.column = field;
                if (field === "name") cell.append(glyph, title);
                if (field === "modified") cell.textContent = entry.modifiedText;
                if (field === "type") cell.textContent = entry.type;
                if (field === "size") cell.textContent = entry.sizeText;
                node.append(cell);
            }
        }
        return node;
    }

    function across() {
        // Use the rendered grid tracks for arrow keys and scroll anchoring.
        return icons ? getComputedStyle(items).gridTemplateColumns.split(" ").length : 1;
    }

    function visibleHeight() {
        return table.clientHeight - header.offsetHeight;
    }

    function renderRows(changed = false) {
        finishBand();
        tap = null;
        // Keep the first visible item at the same offset after a refresh, sort or filter.
        const height = items.firstElementChild?.offsetHeight;
        const top    = height && table.scrollTop ? Math.floor(table.scrollTop / height) * across() : -1;
        const before = rows[top];
        const offset = before ? table.scrollTop - items.children[top].offsetTop : 0;
        const cleared = !changed && rows.length && current === undefined;
        const query = filter.value.toLowerCase();
        rows = page.entries
            .filter(entry => (showHidden || !entry.name.startsWith(".")) && entry.name.toLowerCase().includes(query))
            .map(describe).sort(compare);
        const visible = new Set(rows.map(entry => entry.id));
        selected = new Set([...selected].filter(id => visible.has(id)));
        if (!cleared && !visible.has(current)) current = rows[0]?.id;
        if (!visible.has(anchor)) anchor = current;
        items.replaceChildren(...rows.map(entryNode));
        if (!pending) thumbnails.show(page, rows, items, icons ? iconSize : 0);
        if (before && rows.length) {
            const index = rows.findIndex(entry => entry.id === before.id);
            const first = index >= 0 ? index : Math.min(top, rows.length - 1);
            table.scrollTop = items.children[first].offsetTop + offset;
        }
        count.textContent = rows.length === 1 ? "1 item" : rows.length + " items";
        empty.textContent = query ? "No items match your filter." : "This folder is empty.";
        empty.hidden = !!pending || rows.length > 0;
        updateSelection();
    }

    function singleSelection() {
        return selected.size === 1 ? rows.find(entry => selected.has(entry.id)) : null;
    }

    function canCopyPaths() {
        return !!copy && !signal.aborted && !pending && selected.size > 0;
    }

    async function copyPaths() {
        if (!canCopyPaths()) return;
        const paths = rows.filter(entry => selected.has(entry.id)).map(entry => formatAddress(page, entry));
        try {
            await navigator.clipboard.writeText(paths.join("\n"));
        } catch {
            // A browser can expose the clipboard and still deny this write.
        }
    }

    function updateInfo() {
        if (info.hidden) return;
        const entry = singleSelection();
        const title = entry?.name ?? (selected.size ? selected.size + " items selected" : page.breadcrumbs.at(-1).name);
        info.replaceChildren(icon(entry?.icon ?? "folder"), element("strong", "", title));
        if (entry) info.append(label([entry.type, entry.sizeText, entry.modifiedText].filter(Boolean).join("\n\n")));
        info.append(label(entry ? formatAddress(page, entry) : address));
        info.scrollTop = 0;
    }

    function updateSelection() {
        items.removeAttribute("aria-activedescendant");
        rows.forEach((entry, index) => {
            const node = items.children[index];
            node.setAttribute("aria-selected", String(selected.has(entry.id)));
            node.classList.toggle("current", entry.id === current);
            if (entry.id === current) items.setAttribute("aria-activedescendant", node.id);
        });
        selectedCount.hidden = !selected.size;
        selectedCount.textContent = selected.size + " selected";
        updateInfo();
        reportSelection();
    }

    function reportSelection() {
        if (signal.aborted || pending?.refreshRootPage) return;
        if (copy) {
            copy.title = copyLabel();
            copy.setAttribute("aria-label", copy.title);
            copy.disabled = !canCopyPaths();
        }
        const entry = singleSelection();
        if (pending || !selected.size) selectionChanged(null);
        else if (entry && !entry.directory) selectionChanged(entry.id);
        else if (page.archive === 1) selectionChanged(rows.filter(row => selected.has(row.id)).map(row => row.id));
        else selectionChanged(null);
    }

    function select(row, event = {}, move = false) {
        if (!rows.length) return;
        row = clamp(row, 0, rows.length - 1);
        current = rows[row].id;
        const toggle = event.ctrlKey || event.metaKey;
        if (event.shiftKey) {
            const start = Math.max(0, rows.findIndex(entry => entry.id === anchor));
            if (!toggle) selected.clear();
            for (let i = Math.min(row, start); i <= Math.max(row, start); ++i) selected.add(rows[i].id);
        } else if (!move || !toggle) {
            anchor = current;
            if (!toggle) selected.clear();
            if (!selected.delete(current)) selected.add(current);
        }
        updateSelection();
    }

    function revealCurrent() {
        const node = items.querySelector(".current");
        if (!node) return;
        const bottom = node.offsetTop + node.offsetHeight;
        const height = visibleHeight();
        if (node.offsetTop < table.scrollTop) table.scrollTop = node.offsetTop;
        else if (bottom > table.scrollTop + height) table.scrollTop = bottom - height;
    }

    function activate(id) {
        if (signal.aborted || pending || id === undefined) return;
        if (typeof id === "string") navigate(id);
        else openFile(id);
    }

    let tap, touch;
    items.onclick = event => {
        if (pending) return;
        focusItems();
        const node = event.target.closest(".ex-entry");
        if (!node) return;
        const index = Number(node.dataset.index);
        const double = tap?.node === node && tap.touch === touch &&
            (touch ? event.timeStamp - tap.time < 400 : event.detail === 2);
        tap = double ? null : { node, touch, time: event.timeStamp };
        const toggle = touch && !double && event.target.closest("[data-icon]");
        select(index, toggle ? { ctrlKey: true } : event);
        if (double) activate(rows[index].id);
    };

    items.oncontextmenu = event => {
        event.preventDefault();
        if (pending) return;
        const node = event.target.closest(".ex-entry");
        if (node) {
            const index = Number(node.dataset.index);
            if (!selected.has(rows[index].id)) select(index);
        } else {
            selected.clear();
            updateSelection();
        }
        contextMenu(event.clientX, event.clientY);
    };

    let band;
    function finishBand(cancel = false) {
        if (!band) return;
        const start = band;
        band = null;
        start.box.remove();
        cancelAnimationFrame(start.frame);
        if (items.hasPointerCapture(start.pointer)) items.releasePointerCapture(start.pointer);
        if (cancel) {
            selected = start.selection;
            current = start.current;
            anchor = start.anchor;
            updateSelection();
        }
    }

    function drawBand(final = false) {
        cancelAnimationFrame(band.frame);
        const rect = table.getBoundingClientRect();
        const first = rect.top + header.offsetHeight;
        const last  = rect.top + table.clientHeight;
        const x = clamp(band.clientX - rect.left, 0, table.clientWidth) + table.scrollLeft;
        const y = clamp(band.clientY, first, last) - first + table.scrollTop;
        const left = Math.min(x, band.x), top = Math.min(y, band.y);
        const right = Math.max(x, band.x), bottom = Math.max(y, band.y);
        Object.assign(band.box.style, {
            left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px"
        });
        selected = new Set(band.extend ? band.selection : []);
        current = band.extend ? band.current : undefined;
        anchor = band.extend ? band.anchor : undefined;
        if (right - left + bottom - top >= 10) band.box.hidden = false;
        if (!band.box.hidden) {
            let nearest;
            rows.forEach((entry, index) => {
                const node = items.children[index];
                const margin = icons ? 8 : 12;
                if (right < node.offsetLeft + margin || left > node.offsetLeft + node.offsetWidth - margin ||
                    bottom < node.offsetTop || top > node.offsetTop + node.offsetHeight) return;
                if (!nearest || (y < band.y ? node.offsetTop < nearest.offsetTop : node.offsetTop > nearest.offsetTop) ||
                    (node.offsetTop === nearest.offsetTop && x >= band.x)) {
                    nearest = node;
                    current = anchor = entry.id;
                }
                if (!band.toggle || !selected.delete(entry.id)) selected.add(entry.id);
            });
        }
        updateSelection();
        if (final || band.box.hidden) return;
        const scroll = table.scrollTop;
        if (band.clientY < first + 12) table.scrollTop -= 12;
        if (band.clientY > last - 12) table.scrollTop += 12;
        if (scroll !== table.scrollTop) band.frame = requestAnimationFrame(() => drawBand());
    }

    items.onpointerdown = event => {
        touch = event.pointerType === "touch";
        if (pending || event.button || touch || band) return;
        const rect = items.getBoundingClientRect();
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        if (x >= items.clientWidth || y >= items.clientHeight) return;
        const node = event.target.closest(".ex-entry");
        if (node) {
            const bounds = node.getBoundingClientRect();
            const margin = icons ? 8 : 12;
            if (event.clientX > bounds.left + margin && event.clientX < bounds.right - margin &&
                (!icons || (event.clientY > bounds.top + 8 && event.clientY < bounds.bottom - 8))) return;
        }
        focusItems();
        items.setPointerCapture(event.pointerId);
        const toggle = !event.shiftKey && (event.ctrlKey || event.metaKey);
        band = {
            pointer: event.pointerId, selection: selected, current, anchor, box: div("band"),
            x, y, clientX: event.clientX, clientY: event.clientY,
            toggle, extend: toggle || event.shiftKey
        };
        band.box.hidden = true;
        items.append(band.box);
        drawBand();
    };
    items.onpointermove = event => {
        if (event.pointerId !== band?.pointer) return;
        band.clientX = event.clientX;
        band.clientY = event.clientY;
        cancelAnimationFrame(band.frame);
        band.frame = requestAnimationFrame(() => drawBand());
    };
    items.onpointerup = event => {
        if (event.pointerId !== band?.pointer) return;
        band.clientX = event.clientX;
        band.clientY = event.clientY;
        drawBand(true);
        finishBand();
    };
    items.onlostpointercapture = event => {
        if (event.pointerId === band?.pointer) finishBand(true);
    };

    function listingKey(event, key, control) {
        const index = rows.findIndex(entry => entry.id === current);
        const step = across();
        const height = items.firstElementChild?.offsetHeight || 1;
        const visible = Math.max(1, Math.floor(visibleHeight() / height)) * step;
        switch (key) {
        case "arrowleft":
        case "arrowright":
            if (!icons) return false;
            select(index + (key === "arrowleft" ? -1 : 1), event, true);
            break;
        case "arrowup":   select(index - step, event, true); break;
        case "arrowdown": select(index < 0 ? 0 : index + step, event, true); break;
        case "pageup":    select(index - visible, event, true); break;
        case "pagedown":  select(index + visible, event, true); break;
        case "home":      select(0, event, true); break;
        case "end":       select(rows.length - 1, event, true); break;
        case "enter":     activate(current); break;
        case "backspace": visit(position - 1); break;
        case " ":
            if (index >= 0) select(index, { ctrlKey: true });
            break;
        case "escape":
            selected.clear();
            updateSelection();
            break;
        case "f10":
        case "contextmenu": {
            if (key === "f10" && !event.shiftKey) return false;
            const rect = listing.getBoundingClientRect();
            contextMenu(rect.left + 24, rect.top + 24);
            break;
        }
        default:
            if (control && key === "a") {
                selected = new Set(rows.map(entry => entry.id));
                if (current === undefined) current = anchor = rows[0]?.id;
                updateSelection();
            } else if (!control && !event.altKey && key.length === 1) {
                prefix = (event.timeStamp - typedAt > 1000 ? "" : prefix) + key;
                typedAt = event.timeStamp;
                const match = rows.findIndex(entry => entry.name.toLowerCase().startsWith(prefix));
                if (match >= 0) select(match);
            } else return false;
        }
        revealCurrent();
        return true;
    }

    container.addEventListener("keydown", event => {
        if (event.isComposing || menu) return;
        const key = event.key.toLowerCase();
        const control = event.ctrlKey || event.metaKey;
        const copyPath = key === "c" && ((event.ctrlKey && event.shiftKey && !event.altKey) ||
            (event.metaKey && event.altKey && !event.shiftKey));
        const addressKey = (key === "f4" && !control && !event.altKey && !event.shiftKey) ||
            (key === "d" && event.altKey && !control && !event.shiftKey) ||
            (key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) ||
            (key === "g" && event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey);
        if (band) {
            if (key === "escape") finishBand(true);
        } else if (addressKey) editAddress();
        else if (event.target === editor) {
            if (key !== "escape" && key !== "enter") return;
            if (key === "enter") {
                const location = resolveAddress(page, editor.value);
                if (location) navigate(location);
                else alert.hidden = false;
            }
            focusItems();
        } else if (copyPath && canCopyPaths()) void copyPaths();
        else if (event.altKey && key === "arrowleft") visit(position - 1);
        else if (event.altKey && key === "arrowright") visit(position + 1);
        else if (event.altKey && key === "arrowup") navigate(page.parent);
        else if (key === "f5") {
            if (!pending || pending.location === page.location) refreshListing();
        } else if (key === "f3" || (control && (key === "f" || key === "e"))) {
            filter.focus();
            filter.select();
        } else if (event.target === filter && (key === "escape" || key === "enter")) {
            if (key === "escape") {
                filter.value = "";
                renderRows();
            }
            focusItems();
        } else if (event.target !== items || pending || !listingKey(event, key, control)) return;
        event.preventDefault();
    }, { signal });

    let menu, opener, submenu, hoverTimer, menuOrigin;
    function closeSubmenu() {
        clearTimeout(hoverTimer);
        submenu?.remove();
        submenu = null;
        menu?.querySelector("[aria-haspopup]")?.setAttribute("aria-expanded", "false");
    }

    function closeMenu() {
        closeSubmenu();
        menu?.remove();
        opener?.setAttribute("aria-expanded", "false");
        menu = opener = null;
    }

    function dismissMenu() {
        const target = opener ?? items;
        closeMenu();
        target.focus({ preventScroll: true });
    }

    function menuButton(name, glyph, options) {
        const node = button(name, () => {
            if (node === opener) {
                dismissMenu();
                return;
            }
            closeMenu();
            opener = node;
            opener.setAttribute("aria-expanded", "true");
            const rect = node.getBoundingClientRect();
            menu = popup(options(), rect.left, rect.bottom + 5);
        }, glyph);
        node.setAttribute("aria-haspopup", "menu");
        node.setAttribute("aria-expanded", "false");
        node.append(icon("down"));
        return node;
    }

    function option(name, action, checked, shortcut) {
        const node = button(name, action && (() => {
            dismissMenu();
            action();
        }));
        node.setAttribute("role", checked === undefined ? "menuitem" : "menuitemcheckbox");
        if (checked !== undefined) node.setAttribute("aria-checked", String(checked));
        if (checked) node.prepend(icon("check"));
        if (shortcut) node.append(element("kbd", "", shortcut));
        return node;
    }

    function popup(entries, x, y) {
        if (!menu) menuOrigin = (opener ?? items).getBoundingClientRect();
        const panel = div("menu", ...entries);
        panel.setAttribute("role", "menu");
        panel.tabIndex = -1;
        panel.onkeydown = event => {
            const buttons = [...panel.querySelectorAll("button:enabled")];
            const index = buttons.indexOf(document.activeElement);
            switch (event.key) {
            case "Escape":
            case "Tab":
                dismissMenu();
                break;
            case "ArrowUp":   (buttons[index - 1] ?? buttons.at(-1))?.focus(); break;
            case "ArrowDown": (buttons[index + 1] ?? buttons[0])?.focus(); break;
            case "Home":      buttons[0]?.focus(); break;
            case "End":       buttons.at(-1)?.focus(); break;
            case "ArrowRight":
                if (event.target.hasAttribute("aria-haspopup") && !submenu) event.target.click();
                break;
            case "ArrowLeft":
                if (panel === submenu) {
                    closeSubmenu();
                    menu.querySelector("[aria-haspopup]").focus();
                }
                break;
            default: return;
            }
            event.preventDefault();
            event.stopPropagation();
        };
        container.append(panel);
        panel.style.left = clamp(x, 0, innerWidth - panel.offsetWidth) + "px";
        panel.style.top  = clamp(y, 0, innerHeight - panel.offsetHeight) + "px";
        (panel.querySelector("button:enabled") ?? panel).focus({ preventScroll: true });
        return panel;
    }

    document.addEventListener("pointerdown", event => {
        if (menu && !menu.contains(event.target) && !submenu?.contains(event.target) &&
            !opener?.contains(event.target)) closeMenu();
    }, { signal, capture: true });
    document.addEventListener("scroll", event => {
        if (!menu || event.target === menu || event.target === submenu) return;
        // A scroll queued before the menu opened can arrive after it gained focus.
        const rect = (opener ?? items).getBoundingClientRect();
        if (rect.left !== menuOrigin.left || rect.top !== menuOrigin.top) closeMenu();
    }, { signal, capture: true });

    function sortOptions() {
        const options = Object.entries(fields).map(([field, title]) =>
            option(title, () => order(field, ascending), field === sortField));
        return [
            ...options, element("hr"),
            option("Ascending",  () => order(sortField, true), ascending),
            option("Descending", () => order(sortField, false), !ascending)
        ];
    }

    function layoutOptions() {
        const sizes = [["Extra large", 144], ["Large", 96], ["Medium", 48], ["Small", 24]];
        return [
            ...sizes.map(([title, size]) =>
                option(title + " icons", () => setMode(true, size), icons && iconSize === size)),
            option("Details", () => setMode(false), !icons)
        ];
    }

    function viewOptions() {
        const columnOptions = ["modified", "type", "size"].map(field =>
            option(fields[field] + " column", () => {
                columns[field].hidden = !columns[field].hidden;
                applyLayout();
                renderRows();
            }, !columns[field].hidden));
        return [
            ...layoutOptions(), element("hr"),
            option("Compact view", () => { compact = !compact; applyLayout(); }, compact),
            option("Navigation pane", () => { showPlaces = places.hidden; applyLayout(); }, !places.hidden),
            option("Details pane", toggleInfo, !info.hidden),
            element("hr"),
            option("Hidden items", () => {
                showHidden = !showHidden;
                folders.setHidden(showHidden);
                navigate(pending?.location ?? page.location, pending?.index);
            }, showHidden),
            ...columnOptions
        ];
    }

    function contextMenu(x, y) {
        closeMenu();
        const choices = [];
        const entry = singleSelection();
        if (entry?.directory) choices.push(option("Open", () => activate(entry.id), undefined, "Enter"));
        const download = downloadAction();
        if (download) {
            const shortcut = entry && !entry.directory ? "Enter" : undefined;
            choices.push(option(download.label, download.run, undefined, shortcut));
        }
        if (copy) choices.push(option(copyLabel(), canCopyPaths() ? copyPaths : null, undefined, "Ctrl+Shift+C"));
        if (choices.length) choices.push(element("hr"));

        const layout = button("View", () => {
            clearTimeout(hoverTimer);
            if (submenu) {
                closeSubmenu();
                layout.focus();
                return;
            }
            const rect = menu.getBoundingClientRect();
            const top = layout.getBoundingClientRect().top;
            layout.setAttribute("aria-expanded", "true");
            if (rect.right + rect.width <= innerWidth) submenu = popup(layoutOptions(), rect.right, top);
            else if (rect.left >= rect.width) submenu = popup(layoutOptions(), rect.left - rect.width, top);
            else {
                // Stack the panels without obscuring View or Refresh on a short screen.
                submenu = popup(layoutOptions(), rect.left, rect.bottom);
                const below = innerHeight - rect.bottom;
                const above = below < submenu.offsetHeight && rect.top > below;
                submenu.style.maxHeight = (above ? rect.top : below) + "px";
                submenu.style.top = (above ? rect.top - submenu.offsetHeight : rect.bottom) + "px";
            }
        });
        layout.setAttribute("role", "menuitem");
        layout.setAttribute("aria-haspopup", "menu");
        layout.setAttribute("aria-expanded", "false");
        layout.append(icon("chevron"));
        layout.onpointerenter = event => {
            if (!submenu && event.pointerType === "mouse" && innerWidth >= 2 * menu.offsetWidth) {
                hoverTimer = setTimeout(() => layout.click(), 200);
            }
        };
        layout.onpointerleave = () => clearTimeout(hoverTimer);
        choices.push(layout, option("Refresh", refreshListing, undefined, "F5"));
        menu = popup(choices, x, y);

        // Reserve room before the pointer reaches View so the parent stays put.
        const rect = menu.getBoundingClientRect();
        if (innerWidth >= 2 * rect.width) {
            if (rect.left < rect.width && rect.right + rect.width > innerWidth) {
                menu.style.left = innerWidth - 2 * rect.width + "px";
            }
        } else {
            const reserve = Math.min(2 * layout.offsetHeight, Math.floor(innerHeight / 2));
            if (rect.top < reserve && innerHeight - rect.bottom < reserve) {
                menu.style.maxHeight = innerHeight - reserve + "px";
                menu.style.top = innerHeight - reserve - menu.offsetHeight + "px";
            }
        }
    }

    updateHeaders();
    applyLayout();
    install(firstPage);

    const observer = new ResizeObserver(applyLayout);
    observer.observe(container);
    observer.observe(listing);
    signal.addEventListener("abort", () => {
        observer.disconnect();
        finishBand();
        closeMenu();
    });
    return refreshRoot;
}

function clamp(value, lower, upper) {
    return Math.max(lower, Math.min(upper, value));
}
