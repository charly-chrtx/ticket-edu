'use strict';

(function (global) {
    const DB_NAME = 'ticket_edu_p2p';
    const DB_VERSION = 1;
    const STORE_ROOMS = 'rooms';
    const STORE_FILES = 'files';
    const HOST_KEY_PREFIX = 'ticket_host_';
    const DEFAULT_MAX_AGE_MS = 3 * 60 * 60 * 1000;

    let dbPromise = null;

    function open() {
        if (dbPromise) return dbPromise;

        dbPromise = new Promise((resolve, reject) => {
            if (!global.indexedDB) {
                dbPromise = null;
                reject(new Error('IndexedDB non supporté par ce navigateur.'));
                return;
            }

            const request = global.indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_ROOMS)) {
                    db.createObjectStore(STORE_ROOMS, { keyPath: 'code' });
                }
                if (!db.objectStoreNames.contains(STORE_FILES)) {
                    const fileStore = db.createObjectStore(STORE_FILES, { keyPath: 'id' });
                    fileStore.createIndex('by_room', 'roomCode', { unique: false });
                }
            };

            request.onsuccess = (event) => {
                const db = event.target.result;
                db.onversionchange = () => {
                    db.close();
                    dbPromise = null;
                };
                db.onclose = () => {
                    dbPromise = null;
                };
                resolve(db);
            };

            request.onerror = (event) => {
                dbPromise = null;
                reject(event.target.error || new Error('Erreur ouverture IndexedDB'));
            };
        });

        return dbPromise;
    }

    function normalizeCode(code) {
        return String(code || '').trim().toUpperCase();
    }

    async function saveRoom(room) {
        const db = await open();
        const normalized = {
            ...room,
            code: normalizeCode(room.code),
            updatedAt: Date.now()
        };

        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_ROOMS, 'readwrite');
            const store = tx.objectStore(STORE_ROOMS);
            store.put(normalized);
            tx.oncomplete = () => resolve(normalized);
            tx.onerror = () => reject(tx.error || new Error('Erreur sauvegarde salle'));
        });
    }

    async function getRoom(code) {
        const db = await open();
        const normCode = normalizeCode(code);
        if (!normCode) return null;

        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_ROOMS, 'readonly');
            const store = tx.objectStore(STORE_ROOMS);
            const req = store.get(normCode);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error || new Error('Erreur lecture salle'));
        });
    }

    async function deleteRoom(code) {
        const db = await open();
        const normCode = normalizeCode(code);
        if (!normCode) return;

        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_ROOMS, STORE_FILES], 'readwrite');
            const roomStore = tx.objectStore(STORE_ROOMS);
            const fileStore = tx.objectStore(STORE_FILES);
            const index = fileStore.index('by_room');

            roomStore.delete(normCode);

            const cursorReq = index.openCursor(IDBKeyRange.only(normCode));
            cursorReq.onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    cursor.delete();
                    cursor.continue();
                }
            };

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('Erreur suppression salle'));
        });
    }

    async function saveFile(record) {
        const db = await open();
        const normalized = {
            ...record,
            roomCode: normalizeCode(record.roomCode)
        };

        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_FILES, 'readwrite');
            const store = tx.objectStore(STORE_FILES);
            store.put(normalized);
            tx.oncomplete = () => resolve(normalized);
            tx.onerror = () => reject(tx.error || new Error('Erreur sauvegarde fichier'));
        });
    }

    async function getFile(fileId) {
        const db = await open();
        if (!fileId) return null;

        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_FILES, 'readonly');
            const store = tx.objectStore(STORE_FILES);
            const req = store.get(fileId);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error || new Error('Erreur lecture fichier'));
        });
    }

    async function deleteFile(fileId) {
        const db = await open();
        if (!fileId) return;

        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_FILES, 'readwrite');
            const store = tx.objectStore(STORE_FILES);
            store.delete(fileId);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('Erreur suppression fichier'));
        });
    }

    async function cleanupExpiredRooms(maxAgeMs = DEFAULT_MAX_AGE_MS) {
        const db = await open();
        const allRooms = await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_ROOMS, 'readonly');
            const store = tx.objectStore(STORE_ROOMS);
            const req = store.getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error || new Error('Erreur lecture salles'));
        });

        const now = Date.now();
        let cleaned = 0;

        for (const room of allRooms) {
            const rawActivity = typeof room.updatedAt === 'number'
                ? room.updatedAt
                : (room.createdAt ? new Date(room.createdAt).getTime() : 0);
            const lastActivity = Number.isFinite(rawActivity) ? rawActivity : 0;
            if (now - lastActivity > maxAgeMs) {
                await deleteRoom(room.code);
                unmarkHostedRoom(room.code);
                cleaned++;
            }
        }

        return cleaned;
    }

    function markHostedRoom(code, userId) {
        const norm = normalizeCode(code);
        if (!norm || !userId) return;
        localStorage.setItem(HOST_KEY_PREFIX + norm, userId);
    }

    function isHostedRoom(code, userId) {
        const norm = normalizeCode(code);
        if (!norm || !userId) return false;
        return localStorage.getItem(HOST_KEY_PREFIX + norm) === userId;
    }

    function unmarkHostedRoom(code) {
        const norm = normalizeCode(code);
        if (!norm) return;
        localStorage.removeItem(HOST_KEY_PREFIX + norm);
    }

    global.TicketDB = {
        open,
        saveRoom,
        getRoom,
        deleteRoom,
        saveFile,
        getFile,
        deleteFile,
        cleanupExpiredRooms,
        markHostedRoom,
        isHostedRoom,
        unmarkHostedRoom
    };
})(typeof window !== 'undefined' ? window : globalThis);
