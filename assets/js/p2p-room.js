'use strict';

(function (global) {
    const PEER_PREFIX = 'ticket-edu-room-';
    //under peerjs 16300 byte mtu
    const CHUNK_SIZE = 14 * 1024;
    const MAX_BUFFERED_AMOUNT = 256 * 1024;
    const MAX_FILE_SIZE = 50 * 1024 * 1024;
    //allow encryption overhead above file limit
    const MAX_TRANSFER_BYTES = MAX_FILE_SIZE + 1024 * 1024;
    const MAX_TRANSFER_CHUNKS = Math.ceil(MAX_TRANSFER_BYTES / CHUNK_SIZE);
    const MAX_STORAGE_BYTES = 1.5 * 1024 * 1024 * 1024;
    const MAX_CLIENT_RETRIES = 5;
    const CLIENT_RETRY_DELAY = 3000;
    const HOST_UNAVAILABLE_RETRIES = 5;
    const HOST_RETRY_DELAY = 1500;
    const CONNECT_TIMEOUT_MS = 6000;

    const ICE_SERVERS = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
    ];

    const PEER_OPTIONS = {
        debug: 1,
        pingInterval: 5000,
        config: {
            iceServers: ICE_SERVERS,
            sdpSemantics: 'unified-plan'
        }
    };

    const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

    function getPeerCtor() {
        return (global.peerjs && global.peerjs.Peer) || global.Peer;
    }

    function randomUUID() {
        if (global.crypto && typeof global.crypto.randomUUID === 'function') {
            return global.crypto.randomUUID();
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
        });
    }

    function generateRoomCode(length = 5) {
        const bytes = new Uint8Array(length);
        if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
            global.crypto.getRandomValues(bytes);
        } else {
            for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
        }
        let code = '';
        for (let i = 0; i < length; i++) {
            code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
        }
        return code;
    }

    function normalizeText(str) {
        return String(str || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .trim();
    }

    function deobfuscateText(text) {
        let s = String(text || '');
        s = s.replace(/\b([a-zA-Z0-9@!*$])(?:[\s._-]([a-zA-Z0-9@!*$])){2,}\b/g, (m) =>
            m.replace(/[\s._-]+/g, '')
        );
        s = s.replace(/[a-zA-Z0-9@!$*]+/g, (tok) => {
            if (/^\d+$/.test(tok)) return tok;
            if (!/[013457@!$*]/.test(tok) && !/(.)\1{2,}/i.test(tok)) return tok;
            return tok
                .replace(/0/g, 'o')
                .replace(/3/g, 'e')
                .replace(/4|@/g, 'a')
                .replace(/5|\$/g, 's')
                .replace(/7/g, 't')
                .replace(/!/g, 'i')
                .replace(/1/g, (m, off, str) => {
                    const prev = (str[off - 1] || '').toLowerCase();
                    const next = (str[off + 1] || '').toLowerCase();
                    return (prev === 'u' && next === 'e') ? 'l' : 'i';
                })
                .replace(/(.)\1{2,}/gi, '$1$1');
        });
        return s;
    }

    function containsBannedTerm(text, bannedTerms) {
        if (!text || !Array.isArray(bannedTerms) || bannedTerms.length === 0) return false;
        const source = String(text);
        const cleaned = deobfuscateText(source);
        return bannedTerms.some((term) => {
            const clean = String(term || '').trim();
            if (!clean) return false;
            const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const startsWord = /^[\p{L}\p{N}_]/u.test(clean);
            const endsWord = /[\p{L}\p{N}_]$/u.test(clean);
            const pattern = `${startsWord ? '(?<![\\p{L}\\p{N}_])' : ''}${escaped}${endsWord ? '(?![\\p{L}\\p{N}_])' : ''}`;
            const re = new RegExp(pattern, 'iu');
            return re.test(source) || re.test(cleaned);
        });
    }

    function parseCsvNames(csvText) {
        const cleanText = String(csvText || '').replace(/^\uFEFF/, '');
        const lines = cleanText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

        if (lines.length === 0) return [];

        const sample = lines[0];
        let delimiter = ',';
        if (sample.includes(';')) delimiter = ';';
        else if (sample.includes('\t')) delimiter = '\t';

        const headerKeywords = new Set([
            'nom', 'prenom', 'prénom', 'name', 'firstname', 'lastname',
            'eleve', 'élève', 'classe', 'email', 'mail', 'groupe', 'group'
        ]);

        const splitRow = (line) => {
            const cols = [];
            let current = '';
            let inQuotes = false;
            for (let i = 0; i < line.length; i++) {
                const ch = line[i];
                if (ch === '"') {
                    if (inQuotes && line[i + 1] === '"') {
                        current += '"';
                        i++;
                    } else {
                        inQuotes = !inQuotes;
                    }
                } else if (ch === delimiter && !inQuotes) {
                    cols.push(current.trim());
                    current = '';
                } else {
                    current += ch;
                }
            }
            cols.push(current.trim());
            return cols;
        };

        const seen = new Set();
        const names = [];

        lines.forEach((line, idx) => {
            const cols = splitRow(line).map((c) => c.replace(/^"|"$/g, '').trim());
            if (idx === 0) {
                const isHeader = cols.some((col) => headerKeywords.has(normalizeText(col)));
                if (isHeader) return;
            }

            const nonEmailCols = cols.filter((c) => c && !c.includes('@'));
            if (nonEmailCols.length === 0) return;

            const fullName = nonEmailCols.slice(0, 2).join(' ').replace(/\s+/g, ' ').trim();
            if (!fullName) return;

            const dedupKey = normalizeText(fullName);
            if (!seen.has(dedupKey)) {
                seen.add(dedupKey);
                names.push(fullName);
            }
        });

        return names;
    }

    function matchCsvName(csvNames, query) {
        const normQuery = normalizeText(query);
        if (!normQuery || !Array.isArray(csvNames) || csvNames.length === 0) {
            return { status: 'none' };
        }

        const exactMatches = csvNames.filter((n) => normalizeText(n) === normQuery);
        if (exactMatches.length === 1) {
            return { status: 'found', name: exactMatches[0] };
        }
        if (exactMatches.length > 1) {
            return { status: 'multiple', options: exactMatches };
        }

        const queryTokens = normQuery.split(/\s+/).filter(Boolean);
        const tokenMatches = csvNames.filter((name) => {
            const tokens = normalizeText(name).split(/\s+/).filter(Boolean);
            return queryTokens.every((qt) =>
                tokens.some((tok) => tok === qt || tok.startsWith(qt))
            );
        });

        if (tokenMatches.length === 1) {
            return { status: 'found', name: tokenMatches[0] };
        }
        if (tokenMatches.length > 1) {
            return { status: 'multiple', options: tokenMatches };
        }

        const subMatches = csvNames.filter((n) => normalizeText(n).includes(normQuery));
        if (subMatches.length === 1) {
            return { status: 'found', name: subMatches[0] };
        }
        if (subMatches.length > 1) {
            return { status: 'multiple', options: subMatches };
        }

        return { status: 'none' };
    }

    async function sendFileChunked(conn, meta, blob, onProgress) {
        if (!conn || !conn.open) {
            throw new Error('Connexion fermée');
        }

        const buffer = await blob.arrayBuffer();
        const totalBytes = buffer.byteLength;
        const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE));
        const transferId = randomUUID();

        conn.send({
            type: 'file_transfer_start',
            transferId,
            totalChunks,
            totalBytes,
            meta
        });

        for (let i = 0; i < totalChunks; i++) {
            if (!conn.open) {
                throw new Error('Connexion fermée pendant le transfert');
            }

            while (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFERED_AMOUNT) {
                await new Promise((r) => setTimeout(r, 15));
                if (!conn.open) {
                    throw new Error('Connexion fermée pendant le transfert');
                }
            }

            const start = i * CHUNK_SIZE;
            const len = Math.min(CHUNK_SIZE, totalBytes - start);
            const slice = totalBytes > 0
                ? new Uint8Array(buffer, start, len)
                : new Uint8Array(0);

            conn.send({
                type: 'file_chunk',
                transferId,
                index: i,
                data: slice
            });

            if (onProgress) {
                onProgress(Math.round(((i + 1) / totalChunks) * 100));
            }
            //pace qos0 broker frames on relay
            if (conn.isRelay) {
                await new Promise((r) => setTimeout(r, 5));
            }
        }

        if (!conn.open) {
            throw new Error('Connexion fermée avant la fin du transfert');
        }

        conn.send({
            type: 'file_transfer_end',
            transferId
        });
    }

    class TransferAssembler {
        constructor(onComplete, onChunkProgress, onError) {
            this.transfers = new Map();
            this.onComplete = onComplete;
            this.onChunkProgress = onChunkProgress;
            this.onError = onError;
        }

        handleMessage(msg) {
            if (!msg || typeof msg !== 'object') return false;

            if (msg.type === 'file_transfer_start') {
                if (
                    typeof msg.transferId !== 'string' ||
                    msg.transferId.length === 0 ||
                    !Number.isInteger(msg.totalChunks) ||
                    msg.totalChunks <= 0 ||
                    msg.totalChunks > MAX_TRANSFER_CHUNKS
                ) {
                    if (this.onError) {
                        this.onError(msg.meta || {}, new Error('Transfert invalide ou trop volumineux'));
                    }
                    return true;
                }
                this.transfers.set(msg.transferId, {
                    meta: msg.meta || {},
                    totalChunks: msg.totalChunks,
                    chunks: new Array(msg.totalChunks),
                    received: 0,
                    receivedBytes: 0
                });
                return true;
            }

            if (msg.type === 'file_chunk') {
                const tr = this.transfers.get(msg.transferId);
                if (!tr) return true;
                if (!Number.isInteger(msg.index) || msg.index < 0 || msg.index >= tr.totalChunks) {
                    return true;
                }
                let chunkData = null;
                if (msg.data instanceof Uint8Array) {
                    chunkData = msg.data;
                } else if (msg.data instanceof ArrayBuffer) {
                    chunkData = new Uint8Array(msg.data);
                } else if (ArrayBuffer.isView(msg.data)) {
                    chunkData = new Uint8Array(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength);
                }
                const prevBytes = tr.chunks[msg.index] ? tr.chunks[msg.index].byteLength : 0;
                const nextTotalBytes = tr.receivedBytes - prevBytes + (chunkData ? chunkData.byteLength : 0);
                if (!chunkData || chunkData.byteLength > CHUNK_SIZE + 4096 || nextTotalBytes > MAX_TRANSFER_BYTES) {
                    this.transfers.delete(msg.transferId);
                    if (this.onError) {
                        this.onError(tr.meta, new Error('Segment de transfert invalide'));
                    }
                    return true;
                }
                if (!tr.chunks[msg.index]) {
                    tr.received++;
                }
                tr.receivedBytes = nextTotalBytes;
                tr.chunks[msg.index] = chunkData;
                if (this.onChunkProgress) {
                    const pct = Math.min(100, Math.round((tr.received / tr.totalChunks) * 100));
                    this.onChunkProgress(tr.meta, pct);
                }
                return true;
            }

            if (msg.type === 'file_transfer_end') {
                const tr = this.transfers.get(msg.transferId);
                this.transfers.delete(msg.transferId);
                if (!tr) return true;

                if (tr.received !== tr.totalChunks || !tr.chunks.every(Boolean)) {
                    const err = new Error('Transfert de fichier incomplet');
                    if (this.onError) {
                        this.onError(tr.meta, err);
                    }
                    return true;
                }

                const blob = new Blob(tr.chunks, { type: 'application/octet-stream' });
                if (this.onComplete) {
                    Promise.resolve(this.onComplete(tr.meta, blob)).catch((err) => {
                        console.error('Transfer completion error:', err);
                    });
                }
                return true;
            }

            return false;
        }

        clear() {
            this.transfers.clear();
        }
    }

    class P2PHost {
        constructor(roomCode, userId, bannedTerms = [], callbacks = {}) {
            this.roomCode = String(roomCode || '').trim().toUpperCase();
            this.userId = userId;
            this.bannedTerms = bannedTerms || [];
            this.callbacks = callbacks;
            this.peer = null;
            this.peers = new Map();
            this.roomState = null;
            this.isClosing = false;
            this.hasOpenedOnce = false;
            this.unavailableAttempts = 0;
            this.reconnectAttempts = 0;
            this._unloadHandler = null;
            this.aiModerator = null;
            this.anonCounter = 0;
            this.anonLabels = new Map();
            this.relay = null;
        }

        async start() {
            await global.TicketDB.cleanupExpiredRooms();

            const existing = await global.TicketDB.getRoom(this.roomCode);
            if (existing && existing.ownerId === this.userId) {
                this.roomState = existing;
                if (!Array.isArray(this.roomState.bannedUsers)) {
                    this.roomState.bannedUsers = [];
                }
            } else {
                this.roomState = {
                    code: this.roomCode,
                    ownerId: this.userId,
                    createdAt: new Date().toISOString(),
                    updatedAt: Date.now(),
                    maxTickets: 1,
                    forceName: false,
                    aiEnabled: false,
                    hasCsv: false,
                    csvNames: [],
                    csvFileName: '',
                    bannedUsers: [],
                    tickets: [],
                    announcements: [],
                    deposits: []
                };
                await global.TicketDB.saveRoom(this.roomState);
            }

            this._initPeer();
            if (global.TicketRelay && typeof global.TicketRelay.createHostRelay === 'function') {
                this.relay = global.TicketRelay.createHostRelay(this.roomCode, (virtualConn) => {
                    this._handleIncomingConnection(virtualConn);
                });
                this.relay.start().catch((err) => {
                    console.warn('Host encrypted relay unavailable:', err);
                });
            }
        }

        _initPeer() {
            const PeerCtor = getPeerCtor();
            if (!PeerCtor) {
                if (this.callbacks.onHostError) {
                    this.callbacks.onHostError(new Error('PeerJS non chargé.'));
                }
                return;
            }

            const peerId = PEER_PREFIX + this.roomCode;
            const peer = new PeerCtor(peerId, PEER_OPTIONS);
            this.peer = peer;

            peer.on('open', () => {
                this.hasOpenedOnce = true;
                this.unavailableAttempts = 0;
                this.reconnectAttempts = 0;

                if (!this._unloadHandler) {
                    this._unloadHandler = () => {
                        if (this.relay) {
                            this.relay.close();
                            this.relay = null;
                        }
                        if (this.peer && !this.peer.destroyed) {
                            this.peer.destroy();
                        }
                    };
                    global.addEventListener('pagehide', this._unloadHandler);
                }

                if (this.callbacks.onHostReady) {
                    this.callbacks.onHostReady(this.getHostViewState());
                }
            });

            peer.on('connection', (conn) => {
                this._handleIncomingConnection(conn);
            });

            peer.on('disconnected', () => {
                if (this.isClosing || !this.peer || this.peer.destroyed) return;
                this.reconnectAttempts++;
                const delay = Math.min(6000, this.reconnectAttempts * 2000);
                setTimeout(() => {
                    if (!this.isClosing && this.peer && !this.peer.destroyed && this.peer.disconnected) {
                        try {
                            this.peer.reconnect();
                        } catch (e) {
                            console.warn('Host signaling reconnect failed:', e);
                        }
                    }
                }, delay);
            });

            peer.on('error', (err) => {
                console.error('Host peer error:', err);
                if (!this.hasOpenedOnce && err && err.type === 'unavailable-id') {
                    this.unavailableAttempts++;
                    if (this.unavailableAttempts <= HOST_UNAVAILABLE_RETRIES) {
                        try {
                            peer.destroy();
                        } catch (_) {}
                        setTimeout(() => {
                            if (!this.isClosing) this._initPeer();
                        }, HOST_RETRY_DELAY);
                        return;
                    }
                }

                if (!this.hasOpenedOnce && this.callbacks.onHostError) {
                    this.callbacks.onHostError(err);
                }
            });
        }

        _handleIncomingConnection(conn) {
            const entry = {
                conn,
                userId: null,
                name: null,
                lastTicketName: null,
                joinedAt: new Date().toISOString(),
                assembler: null
            };
            const assembler = new TransferAssembler(
                (meta, blob) => this._handleIncomingTransfer(conn, entry, meta, blob),
                null,
                (meta, err) => {
                    if (meta && meta.reqId) {
                        this._sendRpcResponse(conn, meta.reqId, false, err.message || 'Transfert de fichier incomplet');
                    }
                }
            );
            entry.assembler = assembler;
            this.peers.set(conn.peer, entry);

            conn.on('data', (msg) => {
                if (assembler.handleMessage(msg)) return;
                this._handlePeerMessage(conn, entry, msg);
            });

            const cleanupPeer = () => {
                assembler.clear();
                //prevent race on stale close
                if (this.peers.get(conn.peer) === entry) {
                    this.peers.delete(conn.peer);
                    this._notifyPresence();
                }
            };

            conn.on('close', cleanupPeer);
            conn.on('error', (err) => {
                console.warn('Peer connection error:', err);
                cleanupPeer();
            });
        }

        isUserBanned(userId) {
            if (!userId || !this.roomState || !Array.isArray(this.roomState.bannedUsers)) return false;
            return this.roomState.bannedUsers.some((b) => b.userId === userId);
        }

        _notifyMembersChange() {
            if (this.callbacks.onMembersChange && this.roomState) {
                this.callbacks.onMembersChange(this.getMembersList());
            }
        }

        _notifyPresence() {
            const count = this.getConnectedCount();
            if (this.callbacks.onPresenceChange) {
                this.callbacks.onPresenceChange(count);
            }
            this._notifyMembersChange();
            this._broadcast({ type: 'presence_update', connectedCount: count });
        }

        _broadcast(payload) {
            for (const { conn } of this.peers.values()) {
                if (conn && conn.open) {
                    try {
                        conn.send(payload);
                    } catch (e) {
                        console.warn('Broadcast send failed:', e);
                    }
                }
            }
        }

        _sendRpcResponse(conn, reqId, ok, dataOrError) {
            if (!conn || !conn.open) return;
            const res = ok
                ? { type: 'rpc_res', reqId, ok: true, data: dataOrError }
                : { type: 'rpc_res', reqId, ok: false, error: dataOrError };
            conn.send(res);
        }

        async _handlePeerMessage(conn, entry, msg) {
            if (!msg || typeof msg !== 'object') return;

            if (msg.type === 'hello') {
                const uid = msg.userId || conn.peer;
                if (this.isUserBanned(uid)) {
                    if (conn.open) {
                        try {
                            conn.send({
                                type: 'banned',
                                reason: 'Vous avez été banni de cette salle par le professeur.'
                            });
                        } catch (_) {}
                    }
                    this.peers.delete(conn.peer);
                    setTimeout(() => {
                        try {
                            conn.close();
                        } catch (_) {}
                    }, 120);
                    return;
                }

                entry.userId = uid;
                entry.name = msg.name || null;
                if (!this.anonLabels.has(uid)) {
                    this.anonCounter++;
                    this.anonLabels.set(uid, this.anonCounter);
                }

                if (conn.open) {
                    conn.send({ type: 'state_sync', state: this.getPublicRoomState() });
                }
                this._notifyPresence();
                return;
            }

            if (msg.type === 'rpc') {
                const { reqId, action, payload = {} } = msg;
                try {
                    const result = await this._executeRpc(conn, entry, reqId, action, payload);
                    this._sendRpcResponse(conn, reqId, true, result);
                } catch (err) {
                    this._sendRpcResponse(conn, reqId, false, err.message || 'Erreur serveur P2P');
                }
            }
        }

        async _executeRpc(conn, entry, reqId, action, payload) {
            if (!entry || !entry.userId) {
                throw new Error('Identification P2P requise.');
            }
            const senderId = entry.userId;
            if (this.isUserBanned(senderId)) {
                throw new Error('Vous avez été banni de cette salle.');
            }

            switch (action) {
                case 'get_state':
                    return this.getPublicRoomState();

                case 'set_name':
                    entry.name = payload.name || null;
                    this._notifyMembersChange();
                    return { ok: true };

                case 'check_name':
                    return matchCsvName(this.roomState.csvNames, payload.nameQuery);

                case 'create_ticket': {
                    const nom = String(payload.nom || '').trim();
                    const description = String(payload.description || '').trim();
                    const couleur = payload.couleur || '#cdcdcd';

                    if (!nom) throw new Error('Nom requis.');
                    if (containsBannedTerm(`${nom} ${description}`, this.bannedTerms)) {
                        throw new Error('Contenu bloqué par le filtre local.');
                    }
                    if (this.roomState.aiEnabled && typeof this.aiModerator === 'function') {
                        const verdict = await this.aiModerator(`${nom} ${description}`);
                        if (verdict && verdict.blocked) {
                            throw new Error('Contenu bloqué par la modération IA.');
                        }
                    }

                    const activeForUser = this.roomState.tickets.filter(
                        (t) => t.etat === 'en cours' && t.userId === senderId
                    );
                    if (activeForUser.length >= this.roomState.maxTickets) {
                        throw new Error('Limite de tickets atteinte.');
                    }

                    const ticket = {
                        id: randomUUID(),
                        nom,
                        description,
                        couleur,
                        etat: 'en cours',
                        userId: senderId,
                        dateCreation: new Date().toISOString()
                    };

                    if (!entry.name && nom) {
                        entry.lastTicketName = nom;
                    }

                    this.roomState.tickets.push(ticket);
                    await this.persistAndBroadcast();
                    return ticket;
                }

                case 'delete_ticket': {
                    const idx = this.roomState.tickets.findIndex((t) => t.id === payload.ticketId);
                    if (idx === -1) return { ok: true };

                    const ticket = this.roomState.tickets[idx];
                    if (ticket.userId !== senderId || ticket.etat !== 'en cours') {
                        throw new Error('Action non autorisée.');
                    }

                    this.roomState.tickets.splice(idx, 1);
                    await this.persistAndBroadcast();
                    return { ok: true };
                }

                case 'delete_deposit_file': {
                    let removed = false;
                    for (const dep of this.roomState.deposits) {
                        if (!Array.isArray(dep.files)) continue;
                        const fileIdx = dep.files.findIndex((f) => f.id === payload.fileId);
                        if (fileIdx !== -1) {
                            const fileMeta = dep.files[fileIdx];
                            if (fileMeta.userId !== senderId) {
                                throw new Error('Action non autorisée.');
                            }
                            dep.files.splice(fileIdx, 1);
                            await global.TicketDB.deleteFile(payload.fileId);
                            removed = true;
                            break;
                        }
                    }
                    if (removed) {
                        await this.persistAndBroadcast();
                    }
                    return { ok: true };
                }

                case 'request_file': {
                    const fileRecord = await global.TicketDB.getFile(payload.fileId);
                    if (!fileRecord || !fileRecord.encryptedBlob) {
                        throw new Error('Fichier introuvable');
                    }
                    //stream chunks after rpc ack
                    Promise.resolve().then(() =>
                        sendFileChunked(
                            conn,
                            { kind: 'file_download', reqId, fileId: payload.fileId },
                            fileRecord.encryptedBlob
                        )
                    ).catch((err) => {
                        console.error('File send error:', err);
                    });
                    return { fileId: payload.fileId };
                }

                default:
                    throw new Error(`Action inconnue: ${action}`);
            }
        }

        async _handleIncomingTransfer(conn, entry, meta, blob) {
            if (!meta || meta.kind !== 'deposit_upload') return;
            const reqId = meta.reqId;

            try {
                if (!entry || !entry.userId) {
                    throw new Error('Identification P2P requise.');
                }
                const senderId = entry.userId;
                if (this.isUserBanned(senderId)) {
                    throw new Error('Vous avez été banni de cette salle.');
                }

                const deposit = this.roomState.deposits.find((d) => d.id === meta.depositId);
                if (!deposit) {
                    throw new Error('Dépôt introuvable');
                }

                if (!Array.isArray(deposit.files)) deposit.files = [];
                if (deposit.files.some((f) => f.userId === senderId)) {
                    throw new Error('already_deposited');
                }

                if (meta.customName && containsBannedTerm(meta.customName, this.bannedTerms)) {
                    throw new Error('Contenu bloqué par le filtre local.');
                }
                if (meta.customName && this.roomState.aiEnabled && typeof this.aiModerator === 'function') {
                    const verdict = await this.aiModerator(meta.customName);
                    if (verdict && verdict.blocked) {
                        throw new Error('Contenu bloqué par la modération IA.');
                    }
                }

                if (blob.size > MAX_FILE_SIZE) {
                    throw new Error('Fichier trop volumineux (max 50 Mo).');
                }

                if (this.getTotalStorageBytes() + blob.size > MAX_STORAGE_BYTES) {
                    throw new Error('Limite de stockage de la salle atteinte (1.5 Go).');
                }

                const fileId = randomUUID();
                const createdAt = new Date().toISOString();
                const size = meta.size || blob.size;

                await global.TicketDB.saveFile({
                    id: fileId,
                    roomCode: this.roomCode,
                    ownerId: senderId,
                    originalName: meta.originalName,
                    customName: meta.customName || '',
                    size,
                    encryptedBlob: blob,
                    createdAt
                });

                const fileMeta = {
                    id: fileId,
                    originalName: meta.originalName,
                    customName: meta.customName || '',
                    size,
                    userId: senderId,
                    downloaded: false,
                    createdAt
                };

                deposit.files.push(fileMeta);
                await this.persistAndBroadcast();
                this._sendRpcResponse(conn, reqId, true, fileMeta);

                if (typeof this.callbacks.onDepositFileReceived === 'function') {
                    Promise.resolve(this.callbacks.onDepositFileReceived(deposit, fileMeta, blob)).catch((err) => {
                        console.warn('Live deposit handler error:', err);
                    });
                }
            } catch (err) {
                this._sendRpcResponse(conn, reqId, false, err.message || 'Erreur upload');
            }
        }

        getConnectedCount() {
            const uniqueIds = new Set();
            for (const entry of this.peers.values()) {
                if (entry.conn && entry.conn.open) {
                    const uid = entry.userId || entry.conn.peer;
                    if (uid && uid !== this.userId && !this.isUserBanned(uid)) {
                        uniqueIds.add(uid);
                    }
                }
            }
            return uniqueIds.size + 1;
        }

        getMembersList() {
            const byUser = new Map();
            const connectedNormNames = new Set();

            for (const entry of this.peers.values()) {
                if (!entry.conn || !entry.conn.open) continue;
                const uid = entry.userId || entry.conn.peer;
                if (!uid || uid === this.userId || this.isUserBanned(uid)) continue;

                if (entry.name) {
                    connectedNormNames.add(normalizeText(entry.name));
                }

                if (!byUser.has(uid)) {
                    if (!this.anonLabels.has(uid)) {
                        this.anonCounter++;
                        this.anonLabels.set(uid, this.anonCounter);
                    }
                    const anonIdx = this.anonLabels.get(uid);
                    const displayName = entry.name
                        ? entry.name
                        : (entry.lastTicketName ? `Élève #${anonIdx} (${entry.lastTicketName})` : `Élève #${anonIdx}`);

                    const activeTickets = (this.roomState.tickets || []).filter(
                        (t) => t.userId === uid && t.etat === 'en cours'
                    ).length;
                    const totalTickets = (this.roomState.tickets || []).filter(
                        (t) => t.userId === uid
                    ).length;

                    byUser.set(uid, {
                        userId: uid,
                        displayName,
                        isAnonymous: !entry.name,
                        joinedAt: entry.joinedAt,
                        activeTickets,
                        totalTickets
                    });
                }
            }

            const connected = Array.from(byUser.values()).sort((a, b) =>
                a.displayName.localeCompare(b.displayName, 'fr')
            );

            const csvAbsent = this.roomState.hasCsv && Array.isArray(this.roomState.csvNames)
                ? this.roomState.csvNames.filter((n) => !connectedNormNames.has(normalizeText(n)))
                : [];

            return {
                connected,
                banned: Array.isArray(this.roomState.bannedUsers) ? [...this.roomState.bannedUsers] : [],
                csvAbsent
            };
        }

        pingUser(targetUserId) {
            let sent = false;
            for (const entry of this.peers.values()) {
                if (entry.conn && entry.conn.open && (entry.userId === targetUserId || entry.conn.peer === targetUserId)) {
                    try {
                        entry.conn.send({ type: 'ping_alert', timestamp: Date.now() });
                        sent = true;
                    } catch (e) {
                        console.warn('Ping send failed:', e);
                    }
                }
            }
            return sent;
        }

        kickUser(targetUserId) {
            const toClose = [];
            for (const [peerId, entry] of this.peers.entries()) {
                if (entry.userId === targetUserId || peerId === targetUserId) {
                    toClose.push({ peerId, entry });
                }
            }

            if (toClose.length === 0) return false;

            for (const { peerId, entry } of toClose) {
                if (entry.conn && entry.conn.open) {
                    try {
                        entry.conn.send({
                            type: 'kicked',
                            reason: 'Vous avez été exclu de la salle par le professeur.'
                        });
                    } catch (_) {}
                }
                entry.assembler.clear();
                this.peers.delete(peerId);
                setTimeout(() => {
                    try {
                        entry.conn.close();
                    } catch (_) {}
                }, 120);
            }

            this._notifyPresence();
            return true;
        }

        async banUser(targetUserId, displayName = '') {
            if (!targetUserId) return false;
            if (!Array.isArray(this.roomState.bannedUsers)) {
                this.roomState.bannedUsers = [];
            }

            if (!this.isUserBanned(targetUserId)) {
                this.roomState.bannedUsers.push({
                    userId: targetUserId,
                    name: displayName || 'Élève',
                    bannedAt: new Date().toISOString()
                });
            }

            this.roomState.tickets = (this.roomState.tickets || []).filter(
                (t) => !(t.userId === targetUserId && t.etat === 'en cours')
            );

            for (const [peerId, entry] of this.peers.entries()) {
                if (entry.userId === targetUserId || peerId === targetUserId) {
                    if (entry.conn && entry.conn.open) {
                        try {
                            entry.conn.send({
                                type: 'banned',
                                reason: 'Vous avez été banni de cette salle par le professeur.'
                            });
                        } catch (_) {}
                    }
                    entry.assembler.clear();
                    this.peers.delete(peerId);
                    setTimeout(() => {
                        try {
                            entry.conn.close();
                        } catch (_) {}
                    }, 120);
                }
            }

            await this.persistAndBroadcast();
            this._notifyPresence();
            return true;
        }

        async unbanUser(targetUserId) {
            if (!Array.isArray(this.roomState.bannedUsers)) return;
            this.roomState.bannedUsers = this.roomState.bannedUsers.filter(
                (b) => b.userId !== targetUserId
            );
            await this.persistAndBroadcast();
        }

        getPublicRoomState() {
            const s = this.roomState;
            return {
                code: s.code,
                createdAt: s.createdAt,
                connectedCount: this.getConnectedCount(),
                maxTickets: s.maxTickets,
                forceName: s.forceName,
                aiEnabled: Boolean(s.aiEnabled),
                hasCsv: s.hasCsv,
                tickets: s.tickets || [],
                announcements: s.announcements || [],
                deposits: s.deposits || []
            };
        }

        getHostViewState() {
            return {
                ...this.getPublicRoomState(),
                csvFileName: this.roomState.csvFileName || '',
                members: this.getMembersList(),
                isAdmin: true
            };
        }

        getTotalStorageBytes() {
            let total = 0;
            (this.roomState.announcements || []).forEach((a) => {
                (a.files || []).forEach((f) => {
                    total += f.size || 0;
                });
            });
            (this.roomState.deposits || []).forEach((d) => {
                (d.files || []).forEach((f) => {
                    total += f.size || 0;
                });
            });
            return total;
        }

        async persistAndBroadcast() {
            this.roomState.updatedAt = Date.now();
            await global.TicketDB.saveRoom(this.roomState);

            if (this.callbacks.onStateChange) {
                this.callbacks.onStateChange(this.getHostViewState());
            }
            this._notifyMembersChange();
            this._broadcast({
                type: 'state_sync',
                state: this.getPublicRoomState()
            });
        }

        setAiModerator(fn) {
            this.aiModerator = typeof fn === 'function' ? fn : null;
        }

        async updateSettings({ maxTickets, forceName, aiEnabled }) {
            if (typeof maxTickets === 'number') {
                this.roomState.maxTickets = maxTickets;
            }
            if (typeof forceName === 'boolean' && !this.roomState.hasCsv) {
                this.roomState.forceName = forceName;
            }
            if (typeof aiEnabled === 'boolean') {
                this.roomState.aiEnabled = aiEnabled;
            }
            await this.persistAndBroadcast();
        }

        async setCsv(csvText, fileName) {
            const parsed = parseCsvNames(csvText);
            if (parsed.length === 0) {
                throw new Error('Aucun nom trouvé dans le fichier CSV.');
            }
            this.roomState.csvNames = parsed;
            this.roomState.csvFileName = fileName || 'liste.csv';
            this.roomState.hasCsv = true;
            this.roomState.forceName = true;
            await this.persistAndBroadcast();
        }

        async clearCsv() {
            this.roomState.csvNames = [];
            this.roomState.csvFileName = '';
            this.roomState.hasCsv = false;
            this.roomState.forceName = false;
            await this.persistAndBroadcast();
        }

        async completeTicket(ticketId) {
            const ticket = this.roomState.tickets.find((t) => t.id === ticketId);
            if (!ticket) return;
            ticket.etat = 'terminé';
            await this.persistAndBroadcast();
        }

        async deleteTicket(ticketId) {
            this.roomState.tickets = this.roomState.tickets.filter((t) => t.id !== ticketId);
            await this.persistAndBroadcast();
        }

        async createAnnouncement({ content, color, encryptedFiles = [] }) {
            let newBytes = 0;
            for (const f of encryptedFiles) {
                newBytes += f.size || (f.encryptedBlob ? f.encryptedBlob.size : 0);
            }
            if (this.getTotalStorageBytes() + newBytes > MAX_STORAGE_BYTES) {
                throw new Error('Limite de stockage atteinte (1.5 Go).');
            }

            const createdAt = new Date().toISOString();
            const fileMetas = [];

            for (const f of encryptedFiles) {
                const fileId = randomUUID();
                const size = f.size || (f.encryptedBlob ? f.encryptedBlob.size : 0);
                await global.TicketDB.saveFile({
                    id: fileId,
                    roomCode: this.roomCode,
                    ownerId: this.userId,
                    originalName: f.originalName,
                    customName: '',
                    size,
                    encryptedBlob: f.encryptedBlob,
                    createdAt
                });
                fileMetas.push({
                    id: fileId,
                    originalName: f.originalName,
                    size,
                    createdAt
                });
            }

            this.roomState.announcements.push({
                id: randomUUID(),
                content: String(content || ''),
                color: color || '#cdcdcd',
                createdAt,
                files: fileMetas
            });

            await this.persistAndBroadcast();
        }

        async deleteAnnouncement(announcementId) {
            const ann = this.roomState.announcements.find((a) => a.id === announcementId);
            if (ann && Array.isArray(ann.files)) {
                for (const f of ann.files) {
                    await global.TicketDB.deleteFile(f.id);
                }
            }
            this.roomState.announcements = this.roomState.announcements.filter(
                (a) => a.id !== announcementId
            );
            await this.persistAndBroadcast();
        }

        async deleteAnnouncementFile(announcementId, fileId) {
            const ann = this.roomState.announcements.find((a) => a.id === announcementId);
            if (!ann) return;
            ann.files = (ann.files || []).filter((f) => f.id !== fileId);
            await global.TicketDB.deleteFile(fileId);
            if (!ann.content.trim() && ann.files.length === 0) {
                this.roomState.announcements = this.roomState.announcements.filter(
                    (a) => a.id !== announcementId
                );
            }
            await this.persistAndBroadcast();
        }

        async createDeposit({ name, color, liveDownload = false, liveFolderName = '' }) {
            const cleanName = String(name || '').trim();
            if (!cleanName) throw new Error('Nom du dépôt requis.');

            const dep = {
                id: randomUUID(),
                name: cleanName,
                color: color || '#cdcdcd',
                createdAt: new Date().toISOString(),
                cloudProvider: 'Navigateur (P2P)',
                liveDownload: Boolean(liveDownload),
                liveFolderName: String(liveFolderName || ''),
                files: []
            };
            this.roomState.deposits.push(dep);
            await this.persistAndBroadcast();
            return dep;
        }

        async updateDepositLiveConfig(depositId, { liveDownload, liveFolderName }) {
            const dep = (this.roomState.deposits || []).find((d) => d.id === depositId);
            if (!dep) return null;
            if (typeof liveDownload === 'boolean') dep.liveDownload = liveDownload;
            if (typeof liveFolderName === 'string') dep.liveFolderName = liveFolderName;
            await this.persistAndBroadcast();
            return dep;
        }

        async markFilesDownloaded(depositId, fileIds) {
            const dep = (this.roomState.deposits || []).find((d) => d.id === depositId);
            if (!dep || !Array.isArray(dep.files)) return;
            const idSet = new Set(Array.isArray(fileIds) ? fileIds : [fileIds]);
            let changed = false;
            for (const f of dep.files) {
                if (idSet.has(f.id) && f.downloaded !== true) {
                    f.downloaded = true;
                    changed = true;
                }
            }
            if (changed) {
                await this.persistAndBroadcast();
            }
        }

        getUndownloadedSummary() {
            const deposits = Array.isArray(this.roomState?.deposits) ? this.roomState.deposits : [];
            let totalFiles = 0;
            let undownloadedCount = 0;
            const depositsWithPending = [];

            for (const dep of deposits) {
                const files = Array.isArray(dep.files) ? dep.files : [];
                totalFiles += files.length;
                const pendingCount = files.filter((f) => f.downloaded !== true).length;
                if (pendingCount > 0) {
                    undownloadedCount += pendingCount;
                    depositsWithPending.push({
                        id: dep.id,
                        name: dep.name || 'Dépôt',
                        pendingCount,
                        totalCount: files.length
                    });
                }
            }

            return {
                totalFiles,
                undownloadedCount,
                depositsWithPending
            };
        }

        async deleteDeposit(depositId) {
            const dep = this.roomState.deposits.find((d) => d.id === depositId);
            if (dep && Array.isArray(dep.files)) {
                for (const f of dep.files) {
                    await global.TicketDB.deleteFile(f.id);
                }
            }
            this.roomState.deposits = this.roomState.deposits.filter((d) => d.id !== depositId);
            await this.persistAndBroadcast();
        }

        async getEncryptedFileBlob(fileId) {
            const rec = await global.TicketDB.getFile(fileId);
            return rec ? rec.encryptedBlob : null;
        }

        async closeRoom() {
            this.isClosing = true;
            this._broadcast({ type: 'room_closed' });

            if (this._unloadHandler) {
                global.removeEventListener('pagehide', this._unloadHandler);
                this._unloadHandler = null;
            }

            await new Promise((r) => setTimeout(r, 150));

            if (this.relay) {
                this.relay.close();
                this.relay = null;
            }

            if (this.peer && !this.peer.destroyed) {
                try {
                    this.peer.destroy();
                } catch (_) {}
            }
            this.peers.clear();

            await global.TicketDB.deleteRoom(this.roomCode);
            global.TicketDB.unmarkHostedRoom(this.roomCode);
        }
    }

    class P2PClient {
        constructor(roomCode, userId, studentName = null, callbacks = {}) {
            this.roomCode = String(roomCode || '').trim().toUpperCase();
            this.userId = userId;
            this.studentName = studentName || null;
            this.callbacks = callbacks;

            this.peer = null;
            this.conn = null;
            this.relay = null;
            this.usingRelay = false;
            this._webrtcFailed = false;
            this._attemptId = 0;
            this.hasEverConnected = false;
            this.isClosedByHost = false;
            this.isIntentionalClose = false;
            this.retryCount = 0;
            this._connectTimer = null;
            this._reconnectTimer = null;
            this.pendingRpcs = new Map();
            this.pendingDownloads = new Map();
            this.assembler = new TransferAssembler(
                (meta, blob) => this._handleDownloadComplete(meta, blob),
                (meta, pct) => this._handleDownloadProgress(meta, pct),
                (meta, err) => this._handleDownloadError(meta, err)
            );
        }

        connect() {
            this.isIntentionalClose = false;
            this.isClosedByHost = false;
            this._initPeer();
        }

        _initPeer() {
            const PeerCtor = getPeerCtor();
            if (!PeerCtor) {
                if (this.callbacks.onConnectionFailed) {
                    this.callbacks.onConnectionFailed();
                }
                return;
            }

            if (this.peer && !this.peer.destroyed) {
                try {
                    this.peer.destroy();
                } catch (_) {}
            }

            const peer = new PeerCtor(PEER_OPTIONS);
            this.peer = peer;

            peer.on('open', () => {
                this._connectToHost();
            });

            peer.on('disconnected', () => {
                if (this.usingRelay || this.isClosedByHost || this.isIntentionalClose || !this.peer || this.peer.destroyed) {
                    return;
                }
                try {
                    this.peer.reconnect();
                } catch (_) {}
            });

            peer.on('error', (err) => {
                console.error('Client peer error:', err);
                if (this.usingRelay) return;
                if (err && err.type === 'peer-unavailable') {
                    this._clearConnectTimer();
                    if (!this.hasEverConnected) {
                        if (global.TicketRelay && typeof global.TicketRelay.createClientRelay === 'function') {
                            this._webrtcFailed = true;
                            this._connectViaRelay(true);
                            return;
                        }
                        this.isIntentionalClose = true;
                        if (this.callbacks.onNotFound) {
                            this.callbacks.onNotFound();
                        }
                        return;
                    }
                    this._scheduleReconnect();
                    return;
                }

                if (!this.hasEverConnected || (err && (err.type === 'network' || err.type === 'server-error'))) {
                    this._scheduleReconnect();
                }
            });
        }

        _clearConnectTimer() {
            if (this._connectTimer) {
                clearTimeout(this._connectTimer);
                this._connectTimer = null;
            }
        }

        _closeRelay() {
            if (this.relay) {
                try {
                    this.relay.close(true);
                } catch (_) {}
                this.relay = null;
            }
        }

        _connectToHost() {
            if (!this.peer || this.peer.destroyed || this.isClosedByHost || this.isIntentionalClose) return;

            this._clearConnectTimer();
            const attemptId = ++this._attemptId;
            const hostPeerId = PEER_PREFIX + this.roomCode;
            const conn = this.peer.connect(hostPeerId, {
                reliable: true,
                serialization: 'binary'
            });

            if (!conn) {
                this._scheduleReconnect();
                return;
            }

            this.conn = conn;

            const fallbackToRelay = () => {
                if (attemptId !== this._attemptId || this.isClosedByHost || this.isIntentionalClose || this._webrtcFailed) {
                    return;
                }
                this._webrtcFailed = true;
                this._clearConnectTimer();
                //advance attempt id before closing dead webrtc
                this._attemptId++;
                try {
                    conn.close();
                } catch (_) {}
                if (global.TicketRelay && typeof global.TicketRelay.createClientRelay === 'function') {
                    this._connectViaRelay();
                } else {
                    this._scheduleReconnect();
                }
            };

            let iceWatched = false;
            const watchIce = () => {
                if (iceWatched || attemptId !== this._attemptId) return;
                const pc = conn.peerConnection;
                if (pc && typeof pc.addEventListener === 'function') {
                    iceWatched = true;
                    pc.addEventListener('iceconnectionstatechange', () => {
                        if (pc.iceConnectionState === 'failed' && !conn.open) {
                            fallbackToRelay();
                        }
                    });
                    if (pc.iceConnectionState === 'failed' && !conn.open) {
                        fallbackToRelay();
                    }
                }
            };
            watchIce();
            setTimeout(watchIce, 150);

            this._connectTimer = setTimeout(() => {
                if (!conn.open && !this.isClosedByHost && !this.isIntentionalClose) {
                    fallbackToRelay();
                }
            }, CONNECT_TIMEOUT_MS);

            conn.on('open', () => {
                if (attemptId !== this._attemptId) return;
                this._clearConnectTimer();
                this.usingRelay = false;
                this.hasEverConnected = true;
                this.retryCount = 0;
                conn.send({
                    type: 'hello',
                    userId: this.userId,
                    name: this.studentName
                });
            });

            conn.on('data', (msg) => {
                if (attemptId !== this._attemptId) return;
                if (this.assembler.handleMessage(msg)) return;
                this._handleMessage(msg);
            });

            conn.on('close', () => {
                if (attemptId !== this._attemptId) return;
                this._clearConnectTimer();
                this._rejectAllPending('Connexion perdue avec l\'hôte');
                this.assembler.clear();
                if (!this.isClosedByHost && !this.isIntentionalClose) {
                    this._scheduleReconnect();
                }
            });

            conn.on('error', (err) => {
                console.warn('Client connection error:', err);
                if (attemptId === this._attemptId && !conn.open) {
                    fallbackToRelay();
                }
            });
        }

        async _connectViaRelay(isNotFoundCheck = false) {
            if (this.isClosedByHost || this.isIntentionalClose) return;
            if (!global.TicketRelay || typeof global.TicketRelay.createClientRelay !== 'function') {
                if (isNotFoundCheck && !this.hasEverConnected) {
                    this.isIntentionalClose = true;
                    if (this.callbacks.onNotFound) this.callbacks.onNotFound();
                } else {
                    this._scheduleReconnect();
                }
                return;
            }

            const attemptId = ++this._attemptId;
            this._clearConnectTimer();
            this._closeRelay();

            const relay = global.TicketRelay.createClientRelay(
                this.roomCode,
                isNotFoundCheck ? { handshakeTimeoutMs: 4000 } : {}
            );
            this.relay = relay;
            const conn = relay.conn;
            this.conn = conn;

            conn.on('open', () => {
                if (attemptId !== this._attemptId) return;
                this.usingRelay = true;
                this.hasEverConnected = true;
                this.retryCount = 0;
                conn.send({
                    type: 'hello',
                    userId: this.userId,
                    name: this.studentName
                });
            });

            conn.on('data', (msg) => {
                if (attemptId !== this._attemptId) return;
                if (this.assembler.handleMessage(msg)) return;
                this._handleMessage(msg);
            });

            conn.on('close', () => {
                if (attemptId !== this._attemptId) return;
                this._rejectAllPending('Connexion perdue avec l\'hôte');
                this.assembler.clear();
                if (!this.isClosedByHost && !this.isIntentionalClose) {
                    this._scheduleReconnect();
                }
            });

            conn.on('error', (err) => {
                console.warn('Relay connection error:', err);
            });

            try {
                await relay.connect();
            } catch (err) {
                if (attemptId !== this._attemptId || this.isClosedByHost || this.isIntentionalClose) return;
                console.warn('Relay fallback failed:', err);
                this._closeRelay();
                if (isNotFoundCheck && !this.hasEverConnected) {
                    this.isIntentionalClose = true;
                    if (this.callbacks.onNotFound) this.callbacks.onNotFound();
                    return;
                }
                this._scheduleReconnect();
            }
        }

        _scheduleReconnect() {
            if (this.isClosedByHost || this.isIntentionalClose || this._reconnectTimer) return;

            this.retryCount++;
            if (this.retryCount > MAX_CLIENT_RETRIES) {
                if (this.callbacks.onConnectionFailed) {
                    this.callbacks.onConnectionFailed();
                }
                return;
            }

            if (this.callbacks.onReconnecting) {
                this.callbacks.onReconnecting(this.retryCount);
            }

            this._reconnectTimer = setTimeout(() => {
                this._reconnectTimer = null;
                if (this.isClosedByHost || this.isIntentionalClose) return;

                if (this.usingRelay || this._webrtcFailed) {
                    this._connectViaRelay();
                    return;
                }

                if (!this.peer || this.peer.destroyed) {
                    this._initPeer();
                } else if (this.peer.disconnected) {
                    try {
                        this.peer.reconnect();
                    } catch (_) {
                        this._initPeer();
                    }
                } else {
                    this._connectToHost();
                }
            }, CLIENT_RETRY_DELAY);
        }

        _rejectAllPending(reason) {
            for (const entry of this.pendingRpcs.values()) {
                clearTimeout(entry.timer);
                entry.reject(new Error(reason));
            }
            this.pendingRpcs.clear();

            for (const entry of this.pendingDownloads.values()) {
                clearTimeout(entry.timer);
                entry.reject(new Error(reason));
            }
            this.pendingDownloads.clear();
        }

        _handleMessage(msg) {
            if (!msg || typeof msg !== 'object') return;

            if (msg.type === 'state_sync') {
                if (this.callbacks.onStateSync) {
                    this.callbacks.onStateSync(msg.state);
                }
                return;
            }

            if (msg.type === 'presence_update') {
                if (this.callbacks.onPresenceUpdate) {
                    this.callbacks.onPresenceUpdate(msg.connectedCount);
                }
                return;
            }

            if (msg.type === 'room_closed') {
                this.isClosedByHost = true;
                this._clearConnectTimer();
                if (this._reconnectTimer) {
                    clearTimeout(this._reconnectTimer);
                    this._reconnectTimer = null;
                }
                this._rejectAllPending('Salle fermée par l\'hôte');
                if (this.callbacks.onRoomClosed) {
                    this.callbacks.onRoomClosed();
                }
                return;
            }

            if (msg.type === 'ping_alert') {
                if (this.callbacks.onPing) {
                    this.callbacks.onPing(msg);
                }
                return;
            }

            if (msg.type === 'kicked') {
                this.isClosedByHost = true;
                this._clearConnectTimer();
                if (this._reconnectTimer) {
                    clearTimeout(this._reconnectTimer);
                    this._reconnectTimer = null;
                }
                this._rejectAllPending(msg.reason || 'Exclu de la salle');
                if (this.conn) {
                    try { this.conn.close(); } catch (_) {}
                }
                if (this.peer && !this.peer.destroyed) {
                    try { this.peer.destroy(); } catch (_) {}
                }
                if (this.callbacks.onKicked) {
                    this.callbacks.onKicked(msg.reason || 'Vous avez été exclu de la salle par le professeur.');
                }
                return;
            }

            if (msg.type === 'banned') {
                this.isClosedByHost = true;
                this._clearConnectTimer();
                if (this._reconnectTimer) {
                    clearTimeout(this._reconnectTimer);
                    this._reconnectTimer = null;
                }
                this._rejectAllPending(msg.reason || 'Banni de la salle');
                if (this.conn) {
                    try { this.conn.close(); } catch (_) {}
                }
                if (this.peer && !this.peer.destroyed) {
                    try { this.peer.destroy(); } catch (_) {}
                }
                if (this.callbacks.onBanned) {
                    this.callbacks.onBanned(msg.reason || 'Vous avez été banni de cette salle par le professeur.');
                }
                return;
            }

            if (msg.type === 'rpc_res') {
                const pending = this.pendingRpcs.get(msg.reqId);
                if (pending) {
                    clearTimeout(pending.timer);
                    this.pendingRpcs.delete(msg.reqId);
                    if (msg.ok) {
                        pending.resolve(msg.data);
                    } else {
                        pending.reject(new Error(msg.error || 'Erreur P2P'));
                    }
                }

                //reject pending download on rpc error
                if (!msg.ok) {
                    const dl = this.pendingDownloads.get(msg.reqId);
                    if (dl) {
                        clearTimeout(dl.timer);
                        this.pendingDownloads.delete(msg.reqId);
                        dl.reject(new Error(msg.error || 'Téléchargement impossible'));
                    }
                }
            }
        }

        _handleDownloadProgress(meta, pct) {
            if (!meta || !meta.reqId) return;
            const dl = this.pendingDownloads.get(meta.reqId);
            if (!dl) return;
            //refresh inactivity timeout on each chunk
            clearTimeout(dl.timer);
            dl.timer = setTimeout(() => {
                this.pendingDownloads.delete(meta.reqId);
                dl.reject(new Error('Délai de téléchargement dépassé.'));
            }, 60000);
            if (dl.onProgress) {
                dl.onProgress(pct);
            }
        }

        _handleDownloadError(meta, err) {
            if (!meta || !meta.reqId) return;
            const dl = this.pendingDownloads.get(meta.reqId);
            if (dl) {
                clearTimeout(dl.timer);
                this.pendingDownloads.delete(meta.reqId);
                dl.reject(err instanceof Error ? err : new Error(String(err || 'Erreur de téléchargement')));
            }
        }

        _handleDownloadComplete(meta, blob) {
            if (!meta || meta.kind !== 'file_download' || !meta.reqId) return;
            const dl = this.pendingDownloads.get(meta.reqId);
            if (dl) {
                clearTimeout(dl.timer);
                this.pendingDownloads.delete(meta.reqId);
                dl.resolve(blob);
            }
        }

        rpc(action, payload = {}, timeoutMs = 15000) {
            if (!this.conn || !this.conn.open) {
                return Promise.reject(new Error('Non connecté à l\'hôte de la salle.'));
            }

            const reqId = randomUUID();
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pendingRpcs.delete(reqId);
                    reject(new Error('Délai d\'attente dépassé.'));
                }, timeoutMs);

                this.pendingRpcs.set(reqId, { resolve, reject, timer });
                try {
                    this.conn.send({ type: 'rpc', reqId, action, payload });
                } catch (err) {
                    clearTimeout(timer);
                    this.pendingRpcs.delete(reqId);
                    reject(err);
                }
            });
        }

        checkName(nameQuery) {
            return this.rpc('check_name', { nameQuery });
        }

        setName(name) {
            this.studentName = name;
            return this.rpc('set_name', { name });
        }

        createTicket({ nom, description, couleur }) {
            return this.rpc('create_ticket', {
                nom,
                description,
                couleur,
                userId: this.userId
            });
        }

        deleteTicket(ticketId) {
            return this.rpc('delete_ticket', {
                ticketId,
                userId: this.userId
            });
        }

        deleteDepositFile(fileId) {
            return this.rpc('delete_deposit_file', {
                fileId,
                userId: this.userId
            });
        }

        downloadEncryptedFile(fileId, onProgress) {
            if (!this.conn || !this.conn.open) {
                return Promise.reject(new Error('Non connecté à l\'hôte de la salle.'));
            }

            const reqId = randomUUID();
            const downloadPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pendingDownloads.delete(reqId);
                    reject(new Error('Délai de téléchargement dépassé.'));
                }, 60000);

                this.pendingDownloads.set(reqId, { resolve, reject, onProgress, timer });
            });

            //reuse reqid to pair rpc and chunks
            try {
                this.conn.send({
                    type: 'rpc',
                    reqId,
                    action: 'request_file',
                    payload: { fileId }
                });
            } catch (err) {
                const dl = this.pendingDownloads.get(reqId);
                if (dl) {
                    clearTimeout(dl.timer);
                    this.pendingDownloads.delete(reqId);
                }
                return Promise.reject(err);
            }

            return downloadPromise;
        }

        async uploadDepositFile({ depositId, encryptedBlob, originalName, customName, originalSize }, onProgress) {
            if (!this.conn || !this.conn.open) {
                throw new Error('Non connecté à l\'hôte de la salle.');
            }

            const reqId = randomUUID();
            let pendingEntry = null;
            const ackPromise = new Promise((resolve, reject) => {
                pendingEntry = { resolve, reject, timer: null };
                this.pendingRpcs.set(reqId, pendingEntry);
            });
            ackPromise.catch(() => {});

            try {
                await sendFileChunked(
                    this.conn,
                    {
                        kind: 'deposit_upload',
                        reqId,
                        depositId,
                        userId: this.userId,
                        originalName,
                        customName: customName || '',
                        size: originalSize || encryptedBlob.size
                    },
                    encryptedBlob,
                    onProgress
                );
            } catch (err) {
                const pending = this.pendingRpcs.get(reqId);
                if (pending) {
                    if (pending.timer) clearTimeout(pending.timer);
                    this.pendingRpcs.delete(reqId);
                }
                throw err;
            }

            //start ack timeout after streaming completes
            if (this.pendingRpcs.get(reqId) === pendingEntry) {
                pendingEntry.timer = setTimeout(() => {
                    this.pendingRpcs.delete(reqId);
                    pendingEntry.reject(new Error('Délai d\'envoi dépassé.'));
                }, 60000);
            }

            return ackPromise;
        }

        retryConnect() {
            if (this._reconnectTimer) {
                clearTimeout(this._reconnectTimer);
                this._reconnectTimer = null;
            }
            this._closeRelay();
            this.usingRelay = false;
            this._webrtcFailed = false;
            this.retryCount = 0;
            this.isClosedByHost = false;
            this.isIntentionalClose = false;
            this._initPeer();
        }

        disconnect() {
            this.isIntentionalClose = true;
            this._attemptId++;
            this._clearConnectTimer();
            if (this._reconnectTimer) {
                clearTimeout(this._reconnectTimer);
                this._reconnectTimer = null;
            }
            this._rejectAllPending('Déconnecté');
            this.assembler.clear();
            this._closeRelay();
            this.usingRelay = false;
            this._webrtcFailed = false;
            if (this.conn) {
                try {
                    this.conn.close();
                } catch (_) {}
                this.conn = null;
            }
            if (this.peer && !this.peer.destroyed) {
                try {
                    this.peer.destroy();
                } catch (_) {}
            }
        }
    }

    const api = {
        PEER_PREFIX,
        CHUNK_SIZE,
        MAX_FILE_SIZE,
        MAX_STORAGE_BYTES,
        generateRoomCode,
        normalizeText,
        deobfuscateText,
        containsBannedTerm,
        parseCsvNames,
        matchCsvName,
        sendFileChunked,
        TransferAssembler,
        P2PHost,
        P2PClient
    };

    global.TicketP2P = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
