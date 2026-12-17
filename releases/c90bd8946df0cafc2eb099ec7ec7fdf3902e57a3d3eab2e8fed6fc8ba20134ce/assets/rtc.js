export function failure(code) {
    return Object.assign(new Error(code), { code });
}

export function linkedLife(parent) {
    const life = new AbortController();
    if (parent?.aborted) life.abort(parent.reason);
    else parent?.addEventListener('abort', () => life.abort(parent.reason), {
        once: true, signal: life.signal
    });
    return life;
}

export function deadline(life, milliseconds, code) {
    if (life.signal.aborted) return () => {};
    const timer = setTimeout(() => life.abort(failure(code)), milliseconds);
    const clear = () => {
        clearTimeout(timer);
        life.signal.removeEventListener('abort', clear);
    };
    life.signal.addEventListener('abort', clear, { once: true });
    return clear;
}

// Closing a peer can leave the browser's pending description promise unsettled.
// The signaling deadline and the caller's cancellation must still release the join.
export async function whileLive(operation, signal) {
    let cancel;
    try {
        return await new Promise((resolve, reject) => {
            cancel = () => reject(signal.reason);
            operation.then(resolve, reject);
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
        });
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

function eventValue(target, event, signal, read) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        function finish(value) {
            target.removeEventListener(event, check);
            signal.removeEventListener('abort', abort);
            resolve(value);
        }
        function check(e) {
            const value = read(e);
            if (value !== undefined) finish(value);
        }
        function abort() {
            target.removeEventListener(event, check);
            reject(signal.reason);
        }
        target.addEventListener(event, check);
        signal.addEventListener('abort', abort, { once: true });
    });
}

export function parsePacket(event) {
    try {
        const packet = JSON.parse(event.data);
        if (typeof packet?.type === 'string') return packet;
    } catch { /* A protocol error closes this session. */ }
    return { type: 'invalid' };
}

export function send(socket, packet) {
    if (socket.readyState !== WebSocket.OPEN) throw failure('network');
    socket.send(JSON.stringify(packet));
}

function signalingUrl(path) {
    const config = document.querySelector('meta[name="dropamine-signaling"]');
    if (!config) return new URL(path, location.origin);
    const raw = config.content;
    const target = URL.canParse(raw) ? new URL(raw) : null;
    const local = ['127.0.0.1', 'localhost', '[::1]'];
    const loopback = target && local.includes(location.hostname) && local.includes(target.hostname) &&
        ['http:', 'https:'].includes(target.protocol);
    const firstParty = location.origin === 'https://dropem.now'
        ? target?.origin === 'https://signal.dropem.now'
        : target?.protocol === 'https:' &&
            /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+varinomics\.com$/.test(target.hostname);
    if (!(loopback || firstParty) || (raw !== target.origin && raw !== target.origin + '/')) {
        throw new Error('Invalid dropem.now signaling origin.');
    }
    return new URL(path, target.origin);
}

export async function connect(life) {
    life.signal.throwIfAborted();
    const url = signalingUrl('/signal');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    const failed = event => life.abort(failure(event.code === 1013 ? 'busy' : 'network'));
    socket.addEventListener('close', failed, { signal: life.signal });
    socket.addEventListener('error', failed, { signal: life.signal });
    life.signal.addEventListener('abort', () => socket.close(1000), { once: true });
    const clear = deadline(life, 10_000, 'network');
    try {
        await eventValue(socket, 'open', life.signal, () => true);
        return socket;
    } finally {
        clear();
    }
}

export function request(socket, packet, signal) {
    // WebSocket events cannot run until this JavaScript task has yielded.
    send(socket, packet);
    return eventValue(socket, 'message', signal, parsePacket);
}

// A direct probe and its relay retry must not occupy two recipient slots.
export async function waitForClose(socket, signal) {
    if (socket.readyState === WebSocket.CLOSED) return;
    const life = linkedLife(signal);
    deadline(life, 3000, 'network');
    try {
        await eventValue(socket, 'close', life.signal, () => true);
    } finally {
        life.abort();
    }
}

// A host socket serves several guests. Match the approval to this particular
// guest and release the listener when the guest leaves or sharing stops.
export function authorizeRelay(socket, peer, signal) {
    signal.throwIfAborted();
    send(socket, { type: 'authorize', peer });
    return eventValue(socket, 'message', signal, event => {
        const packet = parsePacket(event);
        if (packet.type === 'authorized' && packet.peer === peer) return packet.relay ?? null;
    });
}

function relayServer(relay) {
    if (!relay || !Array.isArray(relay.urls) || !relay.urls.length ||
        typeof relay.username !== 'string' || !relay.username.trim() ||
        typeof relay.credential !== 'string' || !relay.credential.trim()) return null;
    const firstPartyTurn = /^turns?:(?:[a-z0-9-]+\.)+varinomics\.com(?::\d+)?(?:\?transport=(?:udp|tcp))?$/i;
    if (!relay.urls.every(url => typeof url === 'string' && firstPartyTurn.test(url))) return null;
    return { urls: relay.urls, username: relay.username, credential: relay.credential };
}

// Only public connection settings are common to the tab. A failed request can
// be retried, and a guest leaving cannot cancel another guest's lookup.
let configRequest;
export function loadRtcConfig() {
    const url = signalingUrl('/rtc-config');
    if (configRequest?.url === url.href) return configRequest.promise;
    const promise = fetch(url, {
        signal: AbortSignal.timeout(10_000), credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error'
    }).then(async response => {
        if (!response.ok) throw failure('network');
        const { stun, directFirst } = await response.json();
        if (typeof stun !== 'string' || !/^stun:[\w.-]+(?::\d+)?$/i.test(stun)) throw failure('network');
        return { stun, directFirst: directFirst === true };
    }).catch(() => {
        if (configRequest?.promise === promise) configRequest = undefined;
        return null;
    });
    configRequest = { url: url.href, promise };
    return promise;
}

export async function newConnection(life, relay, { relayOnly = false, config } = {}) {
    const { signal } = life;
    signal.throwIfAborted();
    const turn = relayServer(relay);
    if (relayOnly && !turn) throw failure('direct');
    const iceServers = [];
    if (!relayOnly) {
        const settings = await whileLive(config ?? loadRtcConfig(), signal);
        signal.throwIfAborted();
        if (!settings) throw failure('network');
        iceServers.push({ urls: settings.stun });
    }
    if (turn) iceServers.push(turn);
    let pc;
    try {
        pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
    } catch (error) {
        if (relayOnly) throw failure('direct');
        throw error;
    }
    let established = false;
    let lostTimer;
    function healthy() {
        return pc.connectionState === 'connected' &&
            (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed');
    }
    function stateChanged() {
        const connection = pc.connectionState;
        const ice = pc.iceConnectionState;
        if (healthy()) {
            established = true;
            clearTimeout(lostTimer);
            lostTimer = undefined;
        } else if (ice === 'failed' || connection === 'failed' || ice === 'closed' || connection === 'closed') {
            life.abort(failure(established ? 'route-lost' : 'direct'));
        } else if (established && lostTimer === undefined && (ice === 'disconnected' || connection === 'disconnected')) {
            // ICE can switch candidate pairs in place. Check again when the
            // grace period ends in case the tab's event delivery was suspended.
            lostTimer = setTimeout(() => {
                lostTimer = undefined;
                if (!healthy()) life.abort(failure('route-lost'));
            }, 10_000);
        }
    }
    pc.addEventListener('connectionstatechange', stateChanged, { signal });
    pc.addEventListener('iceconnectionstatechange', stateChanged, { signal });
    signal.addEventListener('abort', () => {
        clearTimeout(lostTimer);
        pc.close();
    }, { once: true });
    return pc;
}

export function incomingChannel(pc, signal) {
    return eventValue(pc, 'datachannel', signal, event => event.channel);
}

export function waitForOpen(channel, signal) {
    signal.throwIfAborted();
    if (channel.readyState === 'open') return;
    if (channel.readyState !== 'connecting') throw failure('direct');
    return eventValue(channel, 'open', signal, () => true);
}

export function untilOpen(channel, signal, callback) {
    if (channel.readyState === 'open') callback();
    else channel.addEventListener('open', callback, { once: true, signal });
}

// A tab without trickle support needs its candidates in the description itself.
// TCP/TLS relay allocations can take longer than a local or STUN candidate.
export async function sendDescription(pc, life, socket, packet, trickle, signaling = life.signal) {
    const { signal } = life;
    await whileLive(pc.setLocalDescription(), signal);
    signal.throwIfAborted();
    if (!trickle && pc.iceGatheringState !== 'complete') {
        await new Promise((resolve, reject) => {
            const finish = () => {
                clearTimeout(timer);
                pc.removeEventListener('icegatheringstatechange', changed);
                signal.removeEventListener('abort', finish);
                if (signal.aborted) reject(signal.reason);
                else resolve();
            };
            const changed = () => {
                if (pc.iceGatheringState === 'complete') finish();
            };
            const config = pc.getConfiguration();
            const gathersRelay = config.iceTransportPolicy === 'relay' || config.iceServers.length > 1;
            const timer = setTimeout(finish, gathersRelay ? 12_000 : 5500);
            pc.addEventListener('icegatheringstatechange', changed);
            signal.addEventListener('abort', finish, { once: true });
        });
    }
    signal.throwIfAborted();
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw failure('direct');
    const gathering  = trickle && pc.iceGatheringState !== 'complete' && !/^a=end-of-candidates\r?$/m.test(sdp);
    let hasCandidate = /^a=candidate:/m.test(sdp);
    if (!gathering && !hasCandidate) throw failure('direct');
    const description = { ...packet, sdp };
    if (trickle && packet.type === 'offer') description.trickle = true;
    send(socket, description);
    if (!gathering) return;

    // Candidates already surfaced are in the SDP. Send that snapshot and
    // subscribe in the same task so the next candidate always follows it.
    function found(event) {
        if (socket.readyState !== WebSocket.OPEN) return;
        const candidate = event.candidate?.candidate ?? '';
        if (candidate) hasCandidate = true;
        else {
            pc.removeEventListener('icecandidate', found);
            if (!hasCandidate) return life.abort(failure('direct'));
        }
        try {
            send(socket, { type: 'candidate', peer: packet.peer, candidate });
        } catch (error) {
            life.abort(error);
        }
    }
    pc.addEventListener('icecandidate', found, { signal: signaling });
}
