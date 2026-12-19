const rowHeight = 26;
const maxRequests = 4;

function branch({ name, location }, parent) {
    return { name, location, parent, depth: parent ? parent.depth + 1 : 0, expanded: !parent, dirty: true };
}

// The tree reads directory names independently of the page that grants downloads.
// A node retains its expansion and children across refreshes of its parent.
export function createFolderTree(firstPage, { requestFolders, navigate, onError, names, icon, signal }) {
    const root = branch(firstPage.breadcrumbs[0]);
    const tree = document.createElement("div");
    tree.className = "ex-tree";
    tree.tabIndex = 0;
    tree.setAttribute("role", "tree");
    tree.setAttribute("aria-label", root.name);
    const space = document.createElement("div");
    const requests = new Map();
    const buttons = new Map();
    const supported = firstPage.folders === 1;
    let showHidden = true;
    let current = root, cursor = root;
    let rows = [], expanded = [];
    let revealPending = false;
    let frame;

    function replaceChildren(node, folders) {
        const previous = new Map(node.children?.map(child => [child.location, child]));
        if (node.activeChild) previous.set(node.activeChild.location, node.activeChild);
        node.children = folders.map(item => previous.get(item.location) ?? branch(item, node));
        node.children.sort((a, b) => names.compare(a.name, b.name));
        if (!node.children.length && node !== root) node.expanded = false;
        node.dirty = node.failed = false;
        node.probe = undefined;
    }

    function invalidate(node) {
        requests.get(node)?.controller.abort();
        node.dirty = true;
        node.failed = false;
        node.probe = undefined;
    }

    function refresh(rootOnly = false) {
        function mark(node) {
            invalidate(node);
            if (!rootOnly) node.children?.forEach(mark);
        }
        mark(root);
        rebuild();
    }

    function follow(page, passive) {
        if (!passive) {
            // An accepted typed address can arrive before any of its ancestor reads.
            for (let node = current.parent; node; node = node.parent) node.activeChild = null;
            current = root;
            for (const crumb of page.breadcrumbs.slice(1)) {
                let child = current.children?.find(item => item.location === crumb.location);
                if (!child) {
                    child = branch(crumb, current);
                    invalidate(current);
                }
                current.activeChild = child;
                current.expanded = true;
                current = child;
            }
            cursor = current;
        }
        // A complete listing already contains all direct children, even while filtered.
        if (!page.previous && !page.next) {
            requests.get(current)?.controller.abort();
            replaceChildren(current, page.entries.filter(item => typeof item.id === "string")
                .map(item => ({ name: item.name, location: item.id })));
        }
        rebuild();
        if (!passive) reveal();
    }

    function rebuild() {
        // A late ancestor read may insert siblings above the accepted path.
        // Follow the cursor only if the user hasn't scrolled away from it.
        const index = cursor.index;
        const top = cursorTop();
        const visible = buttons.has(cursor) && top + rowHeight > tree.scrollTop &&
            top < tree.scrollTop + tree.clientHeight;
        rows = [];
        expanded = [];
        function visit(node) {
            node.index = rows.length;
            rows.push(node);
            const children = (node.children ?? []).filter(child =>
                showHidden || !child.name.startsWith(".") || child === node.activeChild);
            if (node.activeChild && node.dirty && !children.includes(node.activeChild)) {
                children.push(node.activeChild);
            }
            node.hasChildren = !!children.length;
            if (!node.expanded) return;
            if (node.dirty && !node.failed) expanded.push(node);
            for (const child of children) {
                child.last = child === children.at(-1);
                visit(child);
            }
        }
        visit(root);
        while (rows[cursor.index] !== cursor) cursor = cursor.parent;
        draw();
        if (visible && cursor.index !== index) reveal();
    }

    function expandable(node) {
        return node.failed || (node.probe ?? node.hasChildren);
    }

    function toggle(node) {
        if (!expandable(node)) return;
        cursor = node;
        if (node.failed) invalidate(node);
        node.expanded = !node.expanded;
        rebuild();
    }

    async function read(node, firstOnly) {
        const controller = new AbortController();
        requests.set(node, { controller, firstOnly });
        try {
            const folders = await requestFolders(node.location, controller.signal, firstOnly, showHidden);
            if (controller.signal.aborted) return;
            // A bounded probe that ran out of entries to inspect returns null.
            // Leave this branch expandable so a deliberate read can find late children.
            if (firstOnly) node.probe = folders === null || folders.length > 0;
            else replaceChildren(node, folders);
        } catch {
            if (controller.signal.aborted) return;
            // Keep a disclosure for retry. A failed probe does not mean an empty folder.
            node.failed = true;
            if (!firstOnly) {
                if (!node.hasChildren) node.expanded = false;
                onError();
            }
        } finally {
            requests.delete(node);
            if (!signal.aborted) {
                if (firstOnly || controller.signal.aborted) schedule();
                else rebuild();
            }
        }
    }

    function load(visible) {
        const wanted = new Map();
        if (supported && tree.clientHeight) {
            for (const node of expanded) wanted.set(node, false);
            for (const node of visible) {
                if (!node.expanded && node.dirty && !node.failed && node.probe === undefined) wanted.set(node, true);
            }
        }
        // A requested expansion takes priority over an expensive probe of a sibling.
        const next = new Map([...wanted].slice(0, maxRequests));
        for (const [node, job] of requests) {
            if (next.get(node) !== job.firstOnly) job.controller.abort();
        }
        for (const [node, firstOnly] of next) {
            if (requests.size >= maxRequests) break;
            if (!requests.has(node)) void read(node, firstOnly);
        }
    }

    function makeButton(node) {
        const button = document.createElement("button");
        button.type = "button";
        button.tabIndex = -1;
        button.setAttribute("role", "treeitem");
        button.setAttribute("aria-label", node.name);
        button.setAttribute("aria-level", node.depth + 1);
        const label = document.createElement("span");
        label.textContent = node.name;
        const trunks = document.createElement("span");
        trunks.className = "ex-trunks";
        button.append(icon("chevron"), icon("folder"), trunks, label);
        button.onclick = event => {
            tree.focus({ preventScroll: true });
            cursor = node;
            if (event.target === button.firstElementChild) toggle(node);
            else navigate(node.location);
        };
        buttons.set(node, button);
        return button;
    }

    function updateButton(node, depth) {
        const button = buttons.get(node) ?? makeButton(node);
        button.id = "ex-folder-" + node.index;
        button.setAttribute("aria-selected", String(node === current));
        button.classList.toggle("current", node === cursor);
        if (expandable(node)) button.setAttribute("aria-expanded", String(node.expanded));
        else button.removeAttribute("aria-expanded");
        button.children[1].dataset.icon = node.expanded && node.hasChildren ? "open_folder" : "folder";
        button.style.setProperty("--indent", depth * 18 + "px");
        // Continue a vertical guide through descendants until its last sibling.
        const lines = [];
        for (let child = node; depth > 0; --depth, child = child.parent) {
            if (!child.last) lines.push((depth * 18 - 5) + "px 0 var(--edge)");
        }
        button.children[2].style.boxShadow = lines.join(", ");
        return button;
    }

    // Only the root can wrap, to accommodate a two-line date in a narrow pane.
    // Keep an overscan row at either edge without mounting a whole large branch.
    function draw() {
        if (!rows.length || signal.aborted) return;
        updateButton(root, 0);
        const height = tree.clientHeight;
        const top = tree.scrollTop - rootButton.offsetHeight;
        const first = Math.min(rows.length, Math.max(1, Math.floor(top / rowHeight)));
        // While hidden, reserve the entire branch in padding for the first reveal.
        const end = height ? Math.min(rows.length, Math.ceil((top + height) / rowHeight) + 2) : first;
        const visible = rows.slice(first, end);
        const maxDepth = Math.max(1, Math.floor((tree.clientWidth - 86) / 18));
        for (const [node, button] of buttons) {
            if (node !== root && (node.index < first || node.index >= end || rows[node.index] !== node)) {
                button.remove();
                buttons.delete(node);
            }
        }
        space.style.paddingTop = (first - 1) * rowHeight + "px";
        space.style.paddingBottom = (rows.length - end) * rowHeight + "px";
        visible.forEach((node, index) => {
            const button = updateButton(node, Math.min(maxDepth, node.depth));
            if (space.children[index] !== button) space.insertBefore(button, space.children[index] ?? null);
        });
        if (buttons.has(cursor)) tree.setAttribute("aria-activedescendant", buttons.get(cursor).id);
        else tree.removeAttribute("aria-activedescendant");
        load(visible);
    }

    function schedule() {
        if (frame || signal.aborted) return;
        frame = requestAnimationFrame(() => { frame = null; draw(); });
    }

    function cursorTop() {
        return cursor === root ? 0 : rootButton.offsetHeight + (cursor.index - 1) * rowHeight;
    }

    function reveal() {
        revealPending = !tree.clientHeight;
        if (revealPending) return;
        const top = cursorTop();
        const bottom = top + (cursor === root ? rootButton.offsetHeight : rowHeight);
        if (top < tree.scrollTop) tree.scrollTop = top;
        else if (bottom > tree.scrollTop + tree.clientHeight) tree.scrollTop = bottom - tree.clientHeight;
        draw();
    }

    tree.onkeydown = event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
        const index = cursor.index;
        switch (event.key) {
        case "Home":      cursor = root; break;
        case "End":       cursor = rows.at(-1); break;
        case "ArrowUp":   cursor = rows[index - 1] ?? cursor; break;
        case "ArrowDown": cursor = rows[index + 1] ?? cursor; break;
        case "ArrowLeft":
            if (cursor.expanded && expandable(cursor)) toggle(cursor);
            else cursor = cursor.parent ?? cursor;
            break;
        case "ArrowRight":
            if (cursor.expanded && rows[index + 1]?.parent === cursor) cursor = rows[index + 1];
            else if (!cursor.expanded) toggle(cursor);
            break;
        case "Enter":
        case " ": navigate(cursor.location); break;
        default: return;
        }
        event.preventDefault();
        event.stopPropagation();
        reveal();
    };

    const rootButton = makeButton(root);
    tree.append(rootButton, space);
    tree.onscroll = schedule;
    const observer = new ResizeObserver(() => {
        if (revealPending && tree.clientHeight) reveal();
        else schedule();
    });
    observer.observe(tree);
    observer.observe(rootButton);
    signal.addEventListener("abort", () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
        for (const job of requests.values()) job.controller.abort();
    });

    return {
        tree, follow, refresh,
        setHidden(value) {
            showHidden = value;
            refresh();
        }
    };
}
