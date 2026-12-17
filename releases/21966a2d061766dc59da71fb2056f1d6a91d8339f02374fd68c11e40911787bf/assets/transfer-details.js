// Only inspect the selected ICE pair. Candidate lists and signaling addresses
// can describe routes the file never took.
async function selectedPeer(pc, final) {
    let selected;
    try {
        selected = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
        if (selected && (selected.local?.type !== "relay" || turnTransport(selected.local.relayProtocol))) {
            return candidateDetails(selected.remote, selected.local);
        }
    } catch { /* Some engines expose the selection through getStats only. */ }
    let timer;
    try {
        let pending = pc.getStats();
        if (final) {
            // A stalled stats request must not keep the saved download open.
            const timeout = new Promise(resolve => { timer = setTimeout(resolve, 250); });
            pending = Promise.race([pending, timeout]);
        }
        const stats = await pending;
        let pair;
        for (const entry of stats?.values() ?? []) {
            if (entry.type === "transport" && entry.selectedCandidatePairId) {
                pair = stats.get(entry.selectedCandidatePairId);
                if (pair) break;
            }
            if (entry.type === "candidate-pair" && entry.selected === true) pair = entry;
        }
        if (pair) {
            const remote = stats.get(pair.remoteCandidateId);
            const local = stats.get(pair.localCandidateId);
            if (!selected) return candidateDetails(remote, local);
            // Some browsers provide the browser-to-TURN transport in stats
            // alone. Do not copy addresses or mix observations of two routes.
            if (sameCandidate(selected.local, local) && sameCandidate(selected.remote, remote)) {
                return candidateDetails(selected.remote, selected.local, local.relayProtocol);
            }
        }
    } catch { /* Stats can disappear as the channel closes. */ }
    finally { clearTimeout(timer); }
    return selected ? candidateDetails(selected.remote, selected.local) : null;
}

function sameCandidate(candidate, stats) {
    if (!candidate || !stats || candidate.type !== stats.candidateType || candidate.protocol !== stats.protocol ||
        !candidate.port || candidate.port !== stats.port) return false;
    if (candidate.address && stats.address) {
        return candidate.address.replace(/^\[|\]$/g, "") === stats.address.replace(/^\[|\]$/g, "");
    }
    return !!candidate.foundation && candidate.foundation === stats.foundation;
}

function turnTransport(protocol) {
    return ["udp", "tcp", "tls"].includes(protocol) ? "TURN/" + protocol.toUpperCase() : "";
}

const unknownNetwork = { route: "unknown", family: "unknown", transport: "unknown" };

function candidateDetails(remote, local, relayProtocol = local?.relayProtocol) {
    // RTCIceCandidate and RTCIceCandidateStats name this field differently.
    const remoteType = remote?.candidateType ?? remote?.type;
    const localType = local?.candidateType ?? local?.type;
    const direct = ["host", "srflx", "prflx"];
    const route = remoteType === "relay" || localType === "relay" ? "Relay"
        : direct.includes(remoteType) && direct.includes(localType) ? "Direct" : "";
    let address = typeof remote?.address === "string" ? remote.address : "";
    if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
    let family;
    if (!address || address === "0.0.0.0" || address === "::") {
        address = "";
    } else if (address.includes(":")) {
        family = "IPv6";
    } else if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) {
        family = "IPv4";
    }
    // A selected relay address tells us the ICE address family, but is not
    // the remote browser address shown in the participant's local history.
    if (!direct.includes(remoteType)) address = "";
    const port = remote?.port;
    if (address && Number.isInteger(port) && port > 0) {
        address = family === "IPv6" ? `[${address}]:${port}` : `${address}:${port}`;
    }
    const protocol = remote?.protocol || local?.protocol;
    const transport = protocol === "udp" || protocol === "tcp" ? protocol.toUpperCase() : "";
    const access = localType === "relay" ? turnTransport(relayProtocol) : "";
    const connection = [route, route === "Relay" ? access : transport, address && family].filter(Boolean).join(" · ");
    const observedTransport = localType === "relay" ? (access && "turn-" + relayProtocol) : transport.toLowerCase();
    return { display: { address, connection }, network: {
        route: route.toLowerCase() || "unknown", family: family?.toLowerCase() || "unknown",
        transport: observedTransport || "unknown"
    } };
}

export function measureTransfer(pc, report, signal, checkpoint, reportSaved) {
    if (!report && !reportSaved) return {};
    const attempt = {};
    let path;
    let observation = 0;
    let phase = "Connecting";
    const originalStart = checkpoint?.started;
    let started = originalStart;
    let ended;
    let bytes = checkpoint?.received ?? 0;
    let startOffset = 0;
    let lastSample = 0;
    let timer;

    function update() {
        const elapsed = started === undefined ? null : (ended ?? performance.now()) - started;
        report?.({ attempt, path: path?.display, elapsed, bytes: started === undefined ? null : bytes,
            status: phase, complete: phase === "Completed" });
    }

    async function samplePath(final = false) {
        lastSample = performance.now();
        const version = ++observation;
        const selected = await selectedPeer(pc, final);
        if (version !== observation || (!final && (signal.aborted || ended !== undefined))) return;
        if (selected || !final) {
            path = selected;
            update();
        }
        return selected;
    }

    function finish(status) {
        if (ended !== undefined) return;
        ended = performance.now();
        phase = status;
        clearInterval(timer);
        update();
        // Capture the route while the channel still exists. Keep the last
        // selected observation if the browser has already dropped its stats.
        return samplePath(true);
    }
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });

    function onProgress(received) {
        if (ended === undefined) bytes = received - startOffset;
    }

    return {
        finish,
        ready() {
            phase = "Ready";
            update();
            pc.sctp?.transport?.iceTransport?.addEventListener("selectedcandidatepairchange", () => {
                if (ended !== undefined) return;
                path = null;
                update();
                samplePath();
            }, { signal });
            samplePath();
        },
        onStarted(_total, offset = 0, resumed = false, previousStart) {
            if (ended !== undefined || signal.aborted) return;
            // Once the sender verifies the same download, both endpoints can
            // credit its prefix and keep their original clock through the outage.
            const firstStart = previousStart ?? originalStart;
            started = firstStart ?? performance.now();
            startOffset = firstStart === undefined ? offset : 0;
            bytes = offset - startOffset;
            phase = resumed || offset > 0 ? "Resuming" : "Downloading";
            update();
            samplePath();
            // Stalled writes still contribute to elapsed time and average speed.
            timer = setInterval(() => {
                update();
                if (performance.now() - lastSample >= 2000) samplePath();
            }, 500);
        },
        onProgress,
        onSaved(verifiedBytes) {
            onProgress(verifiedBytes);
            const sample = finish("Completed");
            if (sample && reportSaved) {
                return sample.then(selected => reportSaved(verifiedBytes, selected?.network ?? unknownNetwork));
            }
        }
    };
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const headings = { status: "Status", address: "Recipient", bytes: "Received", elapsed: "Elapsed",
    speed: "Avg. speed", connection: "Connection" };
const histories = new WeakMap();

function historyFor(table) {
    let history = histories.get(table);
    if (history) return history;
    history = { attempts: new WeakMap(), denials: [], totals: new Map() };
    histories.set(table, history);
    // An open sender can still have the four-column Completed downloads template.
    const header = table.querySelector("thead tr");
    if (header.cells.length !== Object.keys(headings).length) {
        header.replaceChildren();
        for (const label of Object.values(headings)) {
            const cell = document.createElement("th");
            cell.scope = "col";
            cell.textContent = label;
            header.append(cell);
        }
        table.querySelector("caption").textContent = "Downloads";
    }
    return history;
}

function compactDenials(history, row, status) {
    history.denials.push({ row, status });
    if (history.denials.length <= 64) return;
    const oldest = history.denials.shift();
    let summary = history.totals.get(oldest.status);
    if (!summary) {
        summary = { cell: oldest.row.cells[0], count: 0 };
        oldest.row.dataset.summary = "true";
        history.totals.set(oldest.status, summary);
    } else {
        oldest.row.remove();
    }
    summary.cell.textContent = oldest.status + " × " + number.format(++summary.count);
}

function setStatus(cell, status) {
    if (!cell || cell.textContent === status) return;
    cell.textContent = status;
    if (status === "Completed") cell.dataset.complete = "true";
    else delete cell.dataset.complete;
}

export function showTransfer(table, receipt, append, formatBytes) {
    if (!table) return;
    const { path, elapsed = null, bytes = null, attempt, replaces, denied } = receipt;
    // Recovery clock updates carry no phase. Only a verified receipt can show completion.
    const status = receipt.status ?? (receipt.complete === true ? "Completed" : "—");
    const body = table.querySelector("tbody");
    const history = append ? historyFor(table) : null;
    let row = append ? history.attempts.get(attempt) : body.rows[0];
    if (row === null) return;
    if (history && attempt && replaces && replaces !== attempt) {
        const provisional = history.attempts.get(replaces);
        if (provisional && provisional !== row) provisional.remove();
        // A delayed callback from the discarded connection must not recreate its row.
        history.attempts.set(replaces, null);
    }
    if (!row) {
        row = body.insertRow();
        if (append && attempt) history.attempts.set(attempt, row);
    }
    const duration = elapsed === null ? "—" : elapsed < 1000
        ? number.format(elapsed) + " ms" : number.format(elapsed / 1000) + " s";
    const rate = elapsed > 0 ? bytes / 1000 / elapsed : null;
    let speed = "—";
    if (rate !== null) {
        speed = (rate > 0 && rate < 0.01 ? "<" + number.format(0.01) : number.format(rate)) + " MB/s";
    }
    const values = {};
    if (append) values.status = status;
    else setStatus(table.querySelector("caption [data-field=status]"), status === "Completed" ? status : "");
    values.address = path?.address || "—";
    if (append) values.bytes = bytes === null ? "—" : formatBytes?.(bytes) ?? number.format(bytes) + " bytes";
    values.elapsed = duration;
    values.speed = speed;
    values.connection = path?.connection || "—";
    Object.entries(values).forEach(([field, value], index) => {
        const cell = row.cells[index] || row.insertCell();
        if (!cell.dataset.field) cell.dataset.field = field;
        if (field === "status") setStatus(cell, value);
        else if (cell.textContent !== value) cell.textContent = value;
        if (field === "bytes" && bytes !== null) cell.title = bytes + " bytes";
    });
    if (denied) compactDenials(history, row, status);
    table.hidden = false;
}

export function clearTransfers(table) {
    if (!table) return;
    setStatus(table.querySelector("caption [data-field=status]"), "");
    table.querySelector("tbody").replaceChildren();
    histories.delete(table);
    table.hidden = true;
}
