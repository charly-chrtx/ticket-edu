'use strict';

(function (global) {
    //eu public wss brokers
    const DEFAULT_EU_BROKERS = [
        'wss://broker.hivemq.com:8884/mqtt',
        'wss://test.mosquitto.org:8081'
    ];
    const STALE_CLIENT_MS = 45000;
    const REAPER_INTERVAL_MS = 15000;
    const HEARTBEAT_INTERVAL_MS = 15000;
    const MQTT_PING_INTERVAL_MS = 25000;
    const CONNECT_BROKER_TIMEOUT_MS = 4500;
    const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5500;

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    function getCrypto() {
        return global.crypto;
    }

    function getSubtle() {
        const c = getCrypto();
        return c && c.subtle;
    }

    function getWebSocketCtor() {
        return global.WebSocket;
    }

    function getBrokers() {
        if (Array.isArray(global.TICKET_RELAY_BROKERS) && global.TICKET_RELAY_BROKERS.length > 0) {
            return global.TICKET_RELAY_BROKERS;
        }
        return DEFAULT_EU_BROKERS;
    }

    function randomHex(byteCount) {
        const bytes = new Uint8Array(byteCount);
        const c = getCrypto();
        if (c && typeof c.getRandomValues === 'function') {
            c.getRandomValues(bytes);
        } else {
            for (let i = 0; i < byteCount; i++) bytes[i] = (Math.random() * 256) | 0;
        }
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function toUint8Array(data) {
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        return null;
    }

    async function deriveRelayContext(roomCode) {
        const subtle = getSubtle();
        if (!subtle) throw new Error('Web Crypto indisponible');

        const normalized = String(roomCode || '').trim().toUpperCase();
        if (!normalized) throw new Error('Code de salle invalide');

        const keyMaterial = await subtle.importKey(
            'raw',
            encoder.encode(normalized),
            'PBKDF2',
            false,
            ['deriveKey']
        );

        const key = await subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: encoder.encode('ticket-relay-e2ee-v1'),
                iterations: 100000,
                hash: 'SHA-256'
            },
            keyMaterial,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );

        const hashBuf = await subtle.digest(
            'SHA-256',
            encoder.encode(`ticket-relay-topic-v1:${normalized}`)
        );
        const topicHash = Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 32);

        return {
            key,
            topicPrefix: `tkt/v1/${topicHash}`
        };
    }

    function packFrame(fromPeerId, msg) {
        let binPart = null;
        let headerObj = { from: fromPeerId, msg };

        if (msg && typeof msg === 'object' && msg.type === 'file_chunk') {
            const bytes = toUint8Array(msg.data);
            if (bytes) {
                binPart = bytes;
                headerObj = {
                    from: fromPeerId,
                    hasBin: true,
                    msg: {
                        type: msg.type,
                        transferId: msg.transferId,
                        index: msg.index
                    }
                };
            }
        }

        const headerBytes = encoder.encode(JSON.stringify(headerObj));
        const totalLen = 4 + headerBytes.byteLength + (binPart ? binPart.byteLength : 0);
        const out = new Uint8Array(totalLen);
        const view = new DataView(out.buffer);
        view.setUint32(0, headerBytes.byteLength, false);
        out.set(headerBytes, 4);
        if (binPart) {
            out.set(binPart, 4 + headerBytes.byteLength);
        }
        return out;
    }

    function unpackFrame(rawBytes) {
        const bytes = toUint8Array(rawBytes);
        if (!bytes || bytes.byteLength < 4) return null;

        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const headerLen = view.getUint32(0, false);
        if (headerLen === 0 || 4 + headerLen > bytes.byteLength) return null;

        let header = null;
        try {
            header = JSON.parse(decoder.decode(bytes.subarray(4, 4 + headerLen)));
        } catch (_) {
            return null;
        }

        if (!header || typeof header !== 'object' || typeof header.from !== 'string') {
            return null;
        }

        if (header.hasBin === true && header.msg && typeof header.msg === 'object') {
            header.msg.data = bytes.slice(4 + headerLen);
        }

        return { from: header.from, msg: header.msg };
    }

    async function encryptPayload(key, topic, plainBytes) {
        const subtle = getSubtle();
        const iv = new Uint8Array(12);
        getCrypto().getRandomValues(iv);

        const cipherBuf = await subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: encoder.encode(topic) },
            key,
            plainBytes
        );

        const out = new Uint8Array(12 + cipherBuf.byteLength);
        out.set(iv, 0);
        out.set(new Uint8Array(cipherBuf), 12);
        return out;
    }

    async function decryptPayload(key, topic, wireBytes) {
        const bytes = toUint8Array(wireBytes);
        //reject frames below iv and gcm tag size
        if (!bytes || bytes.byteLength <= 28) return null;

        try {
            const plainBuf = await getSubtle().decrypt(
                {
                    name: 'AES-GCM',
                    iv: bytes.subarray(0, 12),
                    additionalData: encoder.encode(topic)
                },
                key,
                bytes.subarray(12)
            );
            return new Uint8Array(plainBuf);
        } catch (_) {
            return null;
        }
    }

    function encodeVarInt(len) {
        const out = [];
        let x = len;
        do {
            let encoded = x % 128;
            x = Math.floor(x / 128);
            if (x > 0) encoded |= 0x80;
            out.push(encoded);
        } while (x > 0);
        return out;
    }

    function encodeUtf8Field(str) {
        const bytes = encoder.encode(String(str));
        return [(bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
    }

    function buildConnectPacket(clientId, keepAliveSec = 60) {
        const varHeader = [
            0x00, 0x04, 0x4d, 0x51, 0x54, 0x54,
            0x04,
            0x02,
            (keepAliveSec >> 8) & 0xff,
            keepAliveSec & 0xff
        ];
        const payload = encodeUtf8Field(clientId);
        const remaining = varHeader.length + payload.length;
        return new Uint8Array([0x10, ...encodeVarInt(remaining), ...varHeader, ...payload]);
    }

    function buildSubscribePacket(packetId, topic) {
        const varHeader = [(packetId >> 8) & 0xff, packetId & 0xff];
        const payload = [...encodeUtf8Field(topic), 0x00];
        const remaining = varHeader.length + payload.length;
        return new Uint8Array([0x82, ...encodeVarInt(remaining), ...varHeader, ...payload]);
    }

    function buildPublishPacket(topic, payloadBytes) {
        const topicField = encodeUtf8Field(topic);
        const remaining = topicField.length + payloadBytes.byteLength;
        const header = new Uint8Array([0x30, ...encodeVarInt(remaining), ...topicField]);
        const packet = new Uint8Array(header.byteLength + payloadBytes.byteLength);
        packet.set(header, 0);
        packet.set(payloadBytes, header.byteLength);
        return packet;
    }

    class MqttWsClient {
        constructor(options = {}) {
            this.onMessage = options.onMessage || null;
            this.onClose = options.onClose || null;
            this.ws = null;
            this.connected = false;
            this.closed = false;
            this.nextPacketId = 1;
            this.pendingSubacks = new Map();
            this._rxBuf = new Uint8Array(0);
            this._pingTimer = null;
        }

        async connectWithFallback(brokers, timeoutMs = CONNECT_BROKER_TIMEOUT_MS) {
            let lastErr = null;
            for (const url of brokers) {
                if (this.closed) throw new Error('Relay fermé');
                try {
                    await this._connectOne(url, timeoutMs);
                    return url;
                } catch (err) {
                    lastErr = err;
                }
            }
            throw lastErr || new Error('Aucun broker WSS joignable');
        }

        _connectOne(url, timeoutMs) {
            const WsCtor = getWebSocketCtor();
            if (!WsCtor) return Promise.reject(new Error('WebSocket indisponible'));

            this._teardownSocket(true);
            this._rxBuf = new Uint8Array(0);

            return new Promise((resolve, reject) => {
                let settled = false;
                let timer = null;
                const ws = new WsCtor(url, ['mqtt']);
                ws.binaryType = 'arraybuffer';
                this.ws = ws;

                const fail = (err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    this._teardownSocket(true);
                    reject(err instanceof Error ? err : new Error(String(err || 'Erreur WebSocket')));
                };

                timer = setTimeout(() => fail(new Error('Délai broker dépassé')), timeoutMs);

                ws.onopen = () => {
                    if (settled || this.closed) return;
                    try {
                        ws.send(buildConnectPacket(`tkt_${randomHex(8)}`, 60));
                    } catch (err) {
                        fail(err);
                    }
                };

                ws.onmessage = (ev) => {
                    const chunk = toUint8Array(ev.data);
                    if (!chunk) return;
                    this._appendRx(chunk);
                    this._drainPackets((packet) => {
                        if (packet.type === 2) {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            const rc = packet.body[1];
                            if (rc === 0) {
                                this.connected = true;
                                this._startPing();
                                resolve();
                            } else {
                                this._teardownSocket(true);
                                reject(new Error(`MQTT CONNACK ${rc}`));
                            }
                            return true;
                        }
                        return false;
                    });
                };

                ws.onerror = () => {
                    fail(new Error('Erreur WebSocket broker'));
                };

                ws.onclose = () => {
                    const wasConnected = this.connected;
                    this.connected = false;
                    this._stopPing();
                    this._rejectPendingSubacks(new Error('Broker déconnecté'));
                    if (!settled) {
                        fail(new Error('Connexion broker fermée'));
                        return;
                    }
                    if (wasConnected && !this.closed && this.onClose) {
                        this.onClose();
                    }
                };
            });
        }

        _appendRx(chunk) {
            if (this._rxBuf.byteLength === 0) {
                this._rxBuf = chunk.slice();
                return;
            }
            const merged = new Uint8Array(this._rxBuf.byteLength + chunk.byteLength);
            merged.set(this._rxBuf, 0);
            merged.set(chunk, this._rxBuf.byteLength);
            this._rxBuf = merged;
        }

        _drainPackets(onControl) {
            while (this._rxBuf.byteLength >= 2) {
                const firstByte = this._rxBuf[0];
                let multiplier = 1;
                let remainingLen = 0;
                let pos = 1;
                let encodedByte = 0;
                let incomplete = false;

                do {
                    if (pos >= this._rxBuf.byteLength) {
                        incomplete = true;
                        break;
                    }
                    encodedByte = this._rxBuf[pos++];
                    remainingLen += (encodedByte & 0x7f) * multiplier;
                    multiplier *= 128;
                    if (multiplier > 128 * 128 * 128 * 128) {
                        this._rxBuf = new Uint8Array(0);
                        return;
                    }
                } while ((encodedByte & 0x80) !== 0);

                if (incomplete || this._rxBuf.byteLength < pos + remainingLen) break;

                const body = this._rxBuf.subarray(pos, pos + remainingLen);
                this._rxBuf = this._rxBuf.subarray(pos + remainingLen);

                const type = firstByte >> 4;
                const flags = firstByte & 0x0f;

                if (onControl && onControl({ type, flags, body })) continue;

                if (type === 9 && body.byteLength >= 2) {
                    const pid = (body[0] << 8) | body[1];
                    const pending = this.pendingSubacks.get(pid);
                    if (pending) {
                        this.pendingSubacks.delete(pid);
                        clearTimeout(pending.timer);
                        pending.resolve();
                    }
                } else if (type === 3 && body.byteLength >= 2) {
                    const topicLen = (body[0] << 8) | body[1];
                    let offset = 2 + topicLen;
                    if (offset > body.byteLength) continue;
                    const topic = decoder.decode(body.subarray(2, offset));
                    const qos = (flags >> 1) & 0x03;
                    if (qos > 0) offset += 2;
                    if (offset > body.byteLength) continue;
                    if (this.onMessage) {
                        this.onMessage(topic, body.subarray(offset));
                    }
                }
            }
        }

        subscribe(topic, timeoutMs = 4500) {
            if (!this.ws || this.ws.readyState !== 1 || !this.connected) {
                return Promise.reject(new Error('Broker non connecté'));
            }
            const pid = this.nextPacketId;
            this.nextPacketId = pid >= 65535 ? 1 : pid + 1;

            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pendingSubacks.delete(pid);
                    reject(new Error('Délai SUBACK dépassé'));
                }, timeoutMs);
                this.pendingSubacks.set(pid, { resolve, reject, timer });
                try {
                    this.ws.send(buildSubscribePacket(pid, topic));
                } catch (err) {
                    clearTimeout(timer);
                    this.pendingSubacks.delete(pid);
                    reject(err);
                }
            });
        }

        publish(topic, payloadBytes) {
            if (!this.ws || this.ws.readyState !== 1 || !this.connected) return false;
            try {
                this.ws.send(buildPublishPacket(topic, payloadBytes));
                return true;
            } catch (_) {
                return false;
            }
        }

        _startPing() {
            this._stopPing();
            this._pingTimer = setInterval(() => {
                if (this.ws && this.ws.readyState === 1 && this.connected) {
                    try {
                        this.ws.send(new Uint8Array([0xc0, 0x00]));
                    } catch (_) {}
                }
            }, MQTT_PING_INTERVAL_MS);
        }

        _stopPing() {
            if (this._pingTimer) {
                clearInterval(this._pingTimer);
                this._pingTimer = null;
            }
        }

        _rejectPendingSubacks(err) {
            for (const entry of this.pendingSubacks.values()) {
                clearTimeout(entry.timer);
                entry.reject(err);
            }
            this.pendingSubacks.clear();
        }

        _teardownSocket(silent) {
            this._stopPing();
            this.connected = false;
            if (!this.ws) return;
            const ws = this.ws;
            this.ws = null;
            if (silent) {
                ws.onopen = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.onclose = null;
            }
            try {
                if (ws.readyState === 1) {
                    ws.send(new Uint8Array([0xe0, 0x00]));
                }
            } catch (_) {}
            try {
                ws.close();
            } catch (_) {}
        }

        close() {
            this.closed = true;
            this._rejectPendingSubacks(new Error('Relay fermé'));
            this._teardownSocket(true);
        }
    }

    class RelayConnection {
        constructor(peer, sendFn, onCloseFn, wsProvider) {
            this.peer = peer;
            this.open = false;
            this.isRelay = true;
            this._sendFn = sendFn;
            this._onCloseFn = onCloseFn;
            this._wsProvider = wsProvider;
            this._listeners = new Map();
            this._sendChain = Promise.resolve();
            this._closedEmitted = false;
        }

        get dataChannel() {
            return typeof this._wsProvider === 'function' ? this._wsProvider() : null;
        }

        on(event, fn) {
            if (typeof fn !== 'function') return;
            if (!this._listeners.has(event)) this._listeners.set(event, new Set());
            this._listeners.get(event).add(fn);
        }

        off(event, fn) {
            const set = this._listeners.get(event);
            if (set) set.delete(fn);
        }

        _emit(event, arg) {
            const set = this._listeners.get(event);
            if (!set) return;
            for (const fn of [...set]) {
                try {
                    fn(arg);
                } catch (err) {
                    console.error('Relay listener error:', err);
                }
            }
        }

        send(msg) {
            if (!this.open) return;
            //preserve packet ordering across async encryption
            this._sendChain = this._sendChain
                .then(() => this._sendFn(msg))
                .catch((err) => {
                    this._emit('error', err);
                });
        }

        _markClosed(notifyOwner) {
            if (this._closedEmitted) return;
            this._closedEmitted = true;
            this.open = false;
            if (notifyOwner && typeof this._onCloseFn === 'function') {
                this._onCloseFn();
            }
            this._emit('close');
        }

        close() {
            this._markClosed(true);
        }
    }

    class HostRelay {
        constructor(roomCode, onIncomingConnection) {
            this.roomCode = roomCode;
            this.onIncomingConnection = onIncomingConnection;
            this.ctx = null;
            this.mqtt = null;
            this.clients = new Map();
            this.closed = false;
            this._reaperTimer = null;
            this._reconnectTimer = null;
            this._rxChain = Promise.resolve();
        }

        async start() {
            if (this.closed) return;
            this.ctx = await deriveRelayContext(this.roomCode);
            await this._connect();

            if (!this._reaperTimer) {
                this._reaperTimer = setInterval(() => this._reapStale(), REAPER_INTERVAL_MS);
            }
        }

        async _connect() {
            if (this.closed || !this.ctx) return;
            if (this.mqtt) this.mqtt.close();

            const mqtt = new MqttWsClient({
                onMessage: (topic, payload) => {
                    const copy = payload.slice();
                    this._rxChain = this._rxChain.then(() => this._handleIncoming(topic, copy)).catch(() => {});
                },
                onClose: () => {
                    if (!this.closed) this._scheduleReconnect();
                }
            });
            this.mqtt = mqtt;

            await mqtt.connectWithFallback(getBrokers());
            if (this.closed || this.mqtt !== mqtt) return;
            await mqtt.subscribe(`${this.ctx.topicPrefix}/h`);
        }

        _scheduleReconnect() {
            if (this.closed || this._reconnectTimer) return;
            this._reconnectTimer = setTimeout(() => {
                this._reconnectTimer = null;
                this._connect().catch(() => {
                    if (!this.closed) this._scheduleReconnect();
                });
            }, 3000);
        }

        async _sendToClient(clientId, msg) {
            if (this.closed || !this.ctx || !this.mqtt) return;
            const topic = `${this.ctx.topicPrefix}/c/${clientId}`;
            const plain = packFrame('host', msg);
            const wire = await encryptPayload(this.ctx.key, topic, plain);
            this.mqtt.publish(topic, wire);
        }

        async _handleIncoming(topic, wireBytes) {
            if (this.closed || !this.ctx) return;
            const expectedTopic = `${this.ctx.topicPrefix}/h`;
            if (topic !== expectedTopic) return;

            const plain = await decryptPayload(this.ctx.key, topic, wireBytes);
            if (!plain) return;

            const frame = unpackFrame(plain);
            if (!frame || !/^[a-z0-9_-]{4,40}$/i.test(frame.from)) return;

            const { from, msg } = frame;
            if (!msg || typeof msg !== 'object') return;

            if (msg._r === 'bye') {
                const existing = this.clients.get(from);
                if (existing) {
                    this.clients.delete(from);
                    existing.conn._markClosed(false);
                }
                return;
            }

            let entry = this.clients.get(from);
            let isNew = false;

            if (!entry) {
                const conn = new RelayConnection(
                    `relay-${from}`,
                    (payload) => this._sendToClient(from, payload),
                    () => {
                        const cur = this.clients.get(from);
                        if (cur && cur.conn === conn) {
                            this.clients.delete(from);
                            this._sendToClient(from, { _r: 'bye' }).catch(() => {});
                        }
                    },
                    () => (this.mqtt ? this.mqtt.ws : null)
                );
                conn.open = true;
                entry = { conn, lastSeen: Date.now() };
                this.clients.set(from, entry);
                isNew = true;
            } else {
                entry.lastSeen = Date.now();
            }

            if (isNew && typeof this.onIncomingConnection === 'function') {
                this.onIncomingConnection(entry.conn);
            }

            if (msg._r === 'open') {
                this._sendToClient(from, { _r: 'ack' }).catch(() => {});
                return;
            }
            if (msg._r === 'hb') return;

            entry.conn._emit('data', msg);
        }

        _reapStale() {
            const now = Date.now();
            for (const [id, entry] of this.clients.entries()) {
                if (now - entry.lastSeen > STALE_CLIENT_MS) {
                    this.clients.delete(id);
                    entry.conn._markClosed(false);
                }
            }
        }

        close() {
            this.closed = true;
            if (this._reaperTimer) {
                clearInterval(this._reaperTimer);
                this._reaperTimer = null;
            }
            if (this._reconnectTimer) {
                clearTimeout(this._reconnectTimer);
                this._reconnectTimer = null;
            }
            for (const entry of this.clients.values()) {
                entry.conn._markClosed(false);
            }
            this.clients.clear();
            if (this.mqtt) {
                this.mqtt.close();
                this.mqtt = null;
            }
        }
    }

    class ClientRelay {
        constructor(roomCode, options = {}) {
            this.roomCode = roomCode;
            this.handshakeTimeoutMs = options.handshakeTimeoutMs || DEFAULT_HANDSHAKE_TIMEOUT_MS;
            this.localPeerId = randomHex(8);
            this.ctx = null;
            this.mqtt = null;
            this.closed = false;
            this._hbTimer = null;
            this._openRetryTimer = null;
            this._ackResolve = null;
            this._ackReject = null;
            this._unloadHandler = null;
            this._rxChain = Promise.resolve();

            this.conn = new RelayConnection(
                'relay-host',
                (payload) => this._sendToHost(payload),
                () => this.close(true),
                () => (this.mqtt ? this.mqtt.ws : null)
            );
        }

        async connect() {
            if (this.closed) throw new Error('Relay fermé');
            this.ctx = await deriveRelayContext(this.roomCode);

            const mqtt = new MqttWsClient({
                onMessage: (topic, payload) => {
                    const copy = payload.slice();
                    this._rxChain = this._rxChain.then(() => this._handleIncoming(topic, copy)).catch(() => {});
                },
                onClose: () => {
                    if (this._ackReject) {
                        const rej = this._ackReject;
                        this._clearHandshake();
                        rej(new Error('Broker déconnecté'));
                    }
                    if (!this.closed) {
                        this.closed = true;
                        this._stopHeartbeat();
                        this.conn._markClosed(false);
                    }
                }
            });
            this.mqtt = mqtt;

            await mqtt.connectWithFallback(getBrokers());
            if (this.closed) throw new Error('Relay fermé');

            const clientTopic = `${this.ctx.topicPrefix}/c/${this.localPeerId}`;
            await mqtt.subscribe(clientTopic);

            if (!this._unloadHandler && typeof global.addEventListener === 'function') {
                this._unloadHandler = () => this.close(true);
                global.addEventListener('pagehide', this._unloadHandler);
            }

            await new Promise((resolve, reject) => {
                let timer = null;
                this._ackResolve = () => {
                    clearTimeout(timer);
                    this._clearHandshake();
                    resolve();
                };
                this._ackReject = (err) => {
                    clearTimeout(timer);
                    this._clearHandshake();
                    reject(err);
                };

                timer = setTimeout(() => {
                    if (this._ackReject) {
                        this._ackReject(new Error('Hôte injoignable via relay'));
                    }
                }, this.handshakeTimeoutMs);

                this._sendToHost({ _r: 'open' }).catch((err) => {
                    if (this._ackReject) this._ackReject(err);
                });

                this._openRetryTimer = setTimeout(() => {
                    if (this._ackResolve && !this.closed) {
                        this._sendToHost({ _r: 'open' }).catch(() => {});
                    }
                }, 1500);
            });

            this.conn.open = true;
            this._startHeartbeat();
            this.conn._emit('open');
            return this.conn;
        }

        _clearHandshake() {
            if (this._openRetryTimer) {
                clearTimeout(this._openRetryTimer);
                this._openRetryTimer = null;
            }
            this._ackResolve = null;
            this._ackReject = null;
        }

        async _sendToHost(msg) {
            if (this.closed || !this.ctx || !this.mqtt) return;
            const topic = `${this.ctx.topicPrefix}/h`;
            const plain = packFrame(this.localPeerId, msg);
            const wire = await encryptPayload(this.ctx.key, topic, plain);
            this.mqtt.publish(topic, wire);
        }

        async _handleIncoming(topic, wireBytes) {
            if (this.closed || !this.ctx) return;
            const expectedTopic = `${this.ctx.topicPrefix}/c/${this.localPeerId}`;
            if (topic !== expectedTopic) return;

            const plain = await decryptPayload(this.ctx.key, topic, wireBytes);
            if (!plain) return;

            const frame = unpackFrame(plain);
            if (!frame || frame.from !== 'host') return;

            const { msg } = frame;
            if (!msg || typeof msg !== 'object') return;

            if (msg._r === 'ack') {
                if (this._ackResolve) this._ackResolve();
                return;
            }
            if (msg._r === 'bye') {
                this.close(false);
                return;
            }
            if (msg._r === 'hb') return;

            this.conn._emit('data', msg);
        }

        _startHeartbeat() {
            this._stopHeartbeat();
            this._hbTimer = setInterval(() => {
                if (!this.closed && this.conn.open) {
                    this._sendToHost({ _r: 'hb' }).catch(() => {});
                }
            }, HEARTBEAT_INTERVAL_MS);
        }

        _stopHeartbeat() {
            if (this._hbTimer) {
                clearInterval(this._hbTimer);
                this._hbTimer = null;
            }
        }

        close(sendBye = true) {
            if (this.closed) return;
            if (sendBye && this.ctx && this.mqtt && this.mqtt.connected) {
                this._sendToHost({ _r: 'bye' }).catch(() => {});
            }
            this.closed = true;
            this._stopHeartbeat();
            if (this._ackReject) {
                const rej = this._ackReject;
                this._clearHandshake();
                rej(new Error('Relay fermé'));
            }
            if (this._unloadHandler && typeof global.removeEventListener === 'function') {
                global.removeEventListener('pagehide', this._unloadHandler);
                this._unloadHandler = null;
            }
            this.conn._markClosed(false);
            if (this.mqtt) {
                const mqtt = this.mqtt;
                this.mqtt = null;
                //delay socket close so bye packet flushes
                setTimeout(() => mqtt.close(), 60);
            }
        }
    }

    const api = {
        DEFAULT_EU_BROKERS,
        deriveRelayContext,
        packFrame,
        unpackFrame,
        encryptPayload,
        decryptPayload,
        MqttWsClient,
        RelayConnection,
        HostRelay,
        ClientRelay,
        createHostRelay: (roomCode, onIncoming) => new HostRelay(roomCode, onIncoming),
        createClientRelay: (roomCode, opts) => new ClientRelay(roomCode, opts)
    };

    global.TicketRelay = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
