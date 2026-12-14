import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';

env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_ID = 'onnx-community/distilbert-multilingual-toxicity-classifier-ONNX';
const TOXICITY_THRESHOLD = 0.70;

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

let classifierPromise = null;

function getClassifier() {
    if (!classifierPromise) {
        classifierPromise = pipeline('text-classification', MODEL_ID, {
            dtype: 'q8',
            progress_callback: (info) => {
                if (!info || typeof info !== 'object') return;
                self.postMessage({
                    type: 'progress',
                    status: info.status || '',
                    file: info.file || '',
                    progress: typeof info.progress === 'number' ? info.progress : null,
                    loaded: info.loaded || 0,
                    total: info.total || 0
                });
            }
        }).catch((err) => {
            classifierPromise = null;
            throw err;
        });
    }
    return classifierPromise;
}

self.addEventListener('message', async (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init') {
        try {
            await getClassifier();
            self.postMessage({ type: 'ready' });
        } catch (err) {
            classifierPromise = null;
            self.postMessage({
                type: 'error',
                error: (err && err.message) ? err.message : String(err)
            });
        }
        return;
    }

    if (msg.type === 'classify') {
        const { id, text } = msg;
        try {
            const classifier = await getClassifier();
            const cleanedText = deobfuscateText(text);
            const results = await classifier(cleanedText, { top_k: null });
            const list = (Array.isArray(results) ? results : [results]).flat();
            const toxicEntry = list.find(
                (r) => r && String(r.label || '').toLowerCase() === 'toxic'
            );
            const score = toxicEntry && typeof toxicEntry.score === 'number' ? toxicEntry.score : 0;
            const blocked = score >= TOXICITY_THRESHOLD;

            self.postMessage({
                type: 'result',
                id,
                blocked,
                score,
                label: blocked ? 'toxic' : 'not-toxic'
            });
        } catch (err) {
            self.postMessage({
                type: 'error',
                id,
                error: (err && err.message) ? err.message : String(err)
            });
        }
    }
});
