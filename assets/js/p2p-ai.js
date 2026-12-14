'use strict';

(function (global) {
    let worker = null;
    let status = 'idle';
    let initPromise = null;
    const pending = new Map();
    const progressListeners = new Set();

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

    function clearAllPending(fallbackResult) {
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.resolve(fallbackResult);
        }
        pending.clear();
    }

    function init(onProgress) {
        if (status === 'ready') {
            return Promise.resolve(true);
        }

        if (typeof onProgress === 'function') {
            progressListeners.add(onProgress);
        }

        if (initPromise) {
            return initPromise;
        }

        if (typeof Worker === 'undefined') {
            status = 'error';
            return Promise.reject(new Error('Web Workers non supportés par ce navigateur.'));
        }

        status = 'loading';

        initPromise = new Promise((resolve, reject) => {
            try {
                worker = new Worker('./assets/js/ai-worker.js', { type: 'module' });
            } catch (err) {
                status = 'error';
                initPromise = null;
                progressListeners.clear();
                reject(err);
                return;
            }

            worker.onmessage = (event) => {
                const msg = event.data;
                if (!msg || typeof msg !== 'object') return;

                if (msg.type === 'progress') {
                    progressListeners.forEach((cb) => {
                        try {
                            cb(msg);
                        } catch (_) {}
                    });
                    return;
                }

                if (msg.type === 'ready') {
                    status = 'ready';
                    progressListeners.clear();
                    resolve(true);
                    return;
                }

                if (msg.type === 'result') {
                    const entry = pending.get(msg.id);
                    if (entry) {
                        clearTimeout(entry.timer);
                        pending.delete(msg.id);
                        entry.resolve({
                            blocked: Boolean(msg.blocked),
                            score: typeof msg.score === 'number' ? msg.score : 0,
                            label: msg.label || 'not-toxic'
                        });
                    }
                    return;
                }

                if (msg.type === 'error') {
                    if (msg.id) {
                        const entry = pending.get(msg.id);
                        if (entry) {
                            clearTimeout(entry.timer);
                            pending.delete(msg.id);
                            //fail open on inference errors
                            entry.resolve({
                                blocked: false,
                                score: 0,
                                error: msg.error || 'inference_error'
                            });
                        }
                    } else {
                        status = 'error';
                        initPromise = null;
                        progressListeners.clear();
                        clearAllPending({ blocked: false, score: 0, error: 'worker_error' });
                        if (worker) {
                            try {
                                worker.terminate();
                            } catch (_) {}
                            worker = null;
                        }
                        reject(new Error(msg.error || 'Erreur initialisation IA'));
                    }
                }
            };

            worker.onerror = (err) => {
                const message = (err && err.message) ? err.message : 'Erreur Web Worker IA';
                status = 'error';
                const currentInitReject = initPromise ? reject : null;
                initPromise = null;
                progressListeners.clear();
                clearAllPending({ blocked: false, score: 0, error: message });
                if (worker) {
                    try {
                        worker.terminate();
                    } catch (_) {}
                    worker = null;
                }
                if (currentInitReject) {
                    currentInitReject(new Error(message));
                }
            };

            worker.postMessage({ type: 'init' });
        });

        return initPromise;
    }

    function moderate(text, timeoutMs = 10000) {
        const clean = String(text || '').trim();
        if (status !== 'ready' || !worker || !clean) {
            return Promise.resolve({ blocked: false, score: 0, skipped: true });
        }

        const id = randomUUID();
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                resolve({ blocked: false, score: 0, error: 'timeout' });
            }, timeoutMs);

            pending.set(id, { resolve, timer });
            try {
                worker.postMessage({ type: 'classify', id, text: clean });
            } catch (err) {
                clearTimeout(timer);
                pending.delete(id);
                resolve({
                    blocked: false,
                    score: 0,
                    error: (err && err.message) ? err.message : 'post_error'
                });
            }
        });
    }

    function terminate() {
        clearAllPending({ blocked: false, score: 0, skipped: true });
        progressListeners.clear();
        if (worker) {
            try {
                worker.terminate();
            } catch (_) {}
            worker = null;
        }
        initPromise = null;
        status = 'idle';
    }

    function getStatus() {
        return status;
    }

    const api = {
        init,
        moderate,
        terminate,
        getStatus
    };

    global.TicketAI = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
