'use strict';

const max_files = 10;
const max_storage_bytes = 1.5 * 1024 * 1024 * 1024;
const animation_delay = 600;

const url_params = new URLSearchParams(window.location.search);
let room_code = url_params.get('room');
room_code = room_code ? room_code.trim().toUpperCase() : null;
const force_guest = url_params.get('role') === 'guest';

let user_id = force_guest
    ? (sessionStorage.getItem('guestUserId') || (() => {
        const id = crypto.randomUUID();
        sessionStorage.setItem('guestUserId', id);
        return id;
    })())
    : (localStorage.getItem('userId') || crypto.randomUUID());
let is_admin = false;
let is_sending = false;
let max_tickets = 1;
let ai_enabled = false;
let ai_loading = false;
let qr_instance = null;
let csv_mode = false;
let force_name_mode = false;
let student_name = sessionStorage.getItem('student_name_cache');

let tickets_list = [];
let last_ticket_ids = new Set();
let announcements_list = [];
let deposits_list = [];
let pending_files = [];
let current_deposit_target = null;
let deposit_pending_file = null;
let banned_terms = [];
let current_modal_deposit_id = null;
let room_start_time = null;
let stats_interval = null;
let connected_count = 0;

let p2p_host = null;
let p2p_client = null;
let is_host_mode = false;
let current_csv_name = localStorage.getItem('my_csv_name') || '';
let members_data = { connected: [], banned: [], csvAbsent: [] };
const ping_alert_state = { autoTimer: null, soundTimers: [], ctx: null, keyHandler: null };
let allow_unload = false;
const supports_dir_picker = typeof window.showDirectoryPicker === 'function';
const live_folder_handles = new Map();
let pending_live_folder_handle = null;

let crypto_key = null;

let ui_elements = {};
let dot_interval = null;

function is_mobile_device() {
    return Boolean(window.isMobile) ||
        screen.width <= 768 ||
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

function get_index_url(query = '') {
    const file = is_mobile_device() ? 'index-phone.html' : 'index.html';
    return `./${file}${query}`;
}

if (!room_code) {
    window.location.href = get_index_url();
} else if (!force_guest) {
    localStorage.setItem('userId', user_id);
    localStorage.setItem('last_room', room_code);
    localStorage.setItem('last_room_ts', String(Date.now()));
}

function escape_html(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function get_share_url() {
    const u = new URL(window.location.href);
    u.searchParams.delete('role');
    return u.toString();
}

function format_bytes(bytes) {
    if (!bytes || bytes <= 0) return '0 Mo';
    const ko = bytes / 1024;
    if (ko < 1024) return `${Math.max(1, Math.round(ko))} Ko`;
    const mo = ko / 1024;
    if (mo < 1024) return `${mo.toFixed(1)} Mo`;
    const go = mo / 1024;
    return `${go.toFixed(2)} Go`;
}

function format_time_elapsed(date_string) {
    if (!date_string) return '';
    const diff = Date.now() - new Date(date_string).getTime();
    const mins = Math.max(0, Math.floor(diff / 60000));
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (days > 0) return `(${days}${t_or('time.days', 'j')})`;
    if (hours > 0) return `(${hours}${t_or('time.hours', 'h')})`;
    return `(${mins}${t_or('time.mins', 'mins')})`;
}

function rgb_to_hex(rgb_str) {
    const match = rgb_str.match(/rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/);
    if (!match) return '#d40000';
    return "#" + ((1 << 24) + (+match[1] << 16) + (+match[2] << 8) + (+match[3])).toString(16).slice(1);
}

function get_color_from_element(el) {
    if (!el) return '#cdcdcd';
    return el.style.backgroundImage || el.style.backgroundColor || '#cdcdcd';
}

function create_tag(tag, class_name, content = '', style = {}) {
    const el = document.createElement(tag);
    if (class_name) el.className = class_name;
    if (content) el.innerHTML = content;
    Object.assign(el.style, style);
    return el;
}

function start_stats_timer() {
    if (stats_interval) clearInterval(stats_interval);

    const timer_el = document.getElementById('room_timer');
    if (!timer_el || !room_start_time) return;

    const update = () => {
        const diff = Date.now() - room_start_time;
        if (diff < 0) return;

        const secs = Math.floor((diff / 1000) % 60);
        const mins = Math.floor((diff / (1000 * 60)) % 60);
        const hours = Math.floor((diff / (1000 * 60 * 60)));

        const pad = (n) => n.toString().padStart(2, '0');
        timer_el.textContent = `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
    };

    update();
    stats_interval = setInterval(update, 1000);
}

async function init_crypto(room_code_str) {
    const enc = new TextEncoder();
    const key_material = await window.crypto.subtle.importKey(
        "raw", enc.encode(room_code_str), "PBKDF2", false, ["deriveKey"]
    );

    crypto_key = await window.crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: enc.encode("ticket-static-salt"), iterations: 100000, hash: "SHA-256" },
        key_material,
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"]
    );
    console.log('🔒 Crypto key ready');
}

async function encrypt_file(file) {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const buffer = await file.arrayBuffer();
    const encrypted_content = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, crypto_key, buffer);
    return new Blob([iv, encrypted_content], { type: 'application/octet-stream' });
}

async function decrypt_blob(blob) {
    const buffer = await blob.arrayBuffer();
    const iv = buffer.slice(0, 12);
    const data = buffer.slice(12);
    const decrypted_content = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv }, crypto_key, data);
    return new Blob([decrypted_content]);
}

async function get_encrypted_file_blob(file_id, on_progress) {
    if (is_admin && p2p_host) {
        const blob = await p2p_host.getEncryptedFileBlob(file_id);
        if (!blob) throw new Error('Fichier introuvable');
        return blob;
    }
    if (p2p_client) {
        return await p2p_client.downloadEncryptedFile(file_id, on_progress);
    }
    throw new Error('Connexion P2P indisponible');
}

function init_ui() {
    const ids = [
        'copyLink', 'copyText', 'codebutton', 'storageText', 'fileCountText',
        'storageProgressBar', 'announcementContainer', 'announcementArea',
        'adminFilesList', 'right', 'subdiv', 'create', 'createbutton',
        'formOverlay', 'settingsOverlay', 'logoutOverlay', 'name', 'infos',
        'fileUploadContainer', 'adminSettingsSection', 'adminTypeSelector', 'dropArea', 'fileInput',
        'aiToggle', 'aiStatus', 'forceNameToggle', 'reportTicketOverlay',
        'loginOverlay', 'loginName', 'loginEnter', 'issueNameOverlay',
        'nameChoicesContainer', 'csvButton', 'csvInput', 'qrcode-container',
        'depositOverlay', 'depositCustomName', 'depositDropArea', 'depositFileInput',
        'depositSend', 'depositCancel',
        'cloudSection', 'openGlobalReport', 'openAiReport',
        'cloudstoragesolution', 'cloudaccount', 'cloudpath', 'showcloud',
        'openMembersBtn', 'membersOverlay', 'closeMembersOverlay', 'membersSearchInput',
        'membersList', 'membersAbsentSection', 'membersAbsentList',
        'membersBannedSection', 'membersBannedList',
        'membersOnlineBadge', 'membersAbsentBadge', 'membersBannedBadge',
        'liveDownloadSection', 'liveDownloadToggle', 'liveDownloadFolderRow',
        'pickDepositFolderBtn', 'selectedFolderName', 'liveDownloadHint',
        'undownloadedBanner', 'undownloadedBannerText', 'downloadAllPendingBtn',
        'logoutUnsavedWarning', 'logoutUnsavedText', 'logoutDownloadAllBtn',
        'unsavedFilesOverlay', 'unsavedModalLead', 'unsavedDepositsList',
        'unsavedDownloadAllBtn', 'closeUnsavedOverlay', 'linkLiveFolderBtn'
    ];

    ids.forEach(id => {
        ui_elements[id] = document.getElementById(id);
    });
}

function hide_server_only_ui() {
    if (ui_elements.cloudSection) ui_elements.cloudSection.style.display = 'none';
    if (ui_elements.openGlobalReport) {
        const row = ui_elements.openGlobalReport.closest('.setting-row') || ui_elements.openGlobalReport.parentElement;
        if (row) row.style.display = 'none';
    }
    if (ui_elements.openAiReport) ui_elements.openAiReport.style.display = 'none';
}

function update_ai_status(mode, detail = '') {
    const el = ui_elements.aiStatus;
    if (!el) return;

    if (mode === 'ready') {
        const txt = window.localeManager?.translate('js_dynamic.ai_active');
        el.textContent = (txt && txt !== 'js_dynamic.ai_active')
            ? txt
            : 'IA locale active (DistilBERT multilingue)';
        el.style.color = '#4CAF50';
    } else if (mode === 'loading') {
        el.textContent = detail
            ? `Chargement IA locale... ${detail}`
            : 'Chargement IA locale...';
        el.style.color = '#2196F3';
    } else if (mode === 'error') {
        el.textContent = 'IA indisponible (filtre local actif)';
        el.style.color = '#ff9800';
    } else {
        const txt = window.localeManager?.translate('js_dynamic.ai_disabled');
        el.textContent = (txt && txt !== 'js_dynamic.ai_disabled')
            ? txt
            : 'IA désactivée (filtre local actif)';
        el.style.color = '#ff9800';
    }
}

async function enable_host_ai() {
    if (!is_admin || !p2p_host || !window.TicketAI) return;
    if (ai_loading) return;

    ai_loading = true;
    if (ui_elements.aiToggle) {
        ui_elements.aiToggle.checked = true;
        ui_elements.aiToggle.disabled = true;
    }
    update_ai_status('loading', 'initialisation...');

    try {
        await window.TicketAI.init((info) => {
            if (!info) return;
            const isModelFile = typeof info.file === 'string' && info.file.endsWith('.onnx');
            if (typeof info.progress === 'number' && (isModelFile || info.status === 'progress')) {
                const pct = Math.min(100, Math.round(info.progress));
                if (info.total > 0) {
                    const loadedMb = (info.loaded / (1024 * 1024)).toFixed(1);
                    const totalMb = (info.total / (1024 * 1024)).toFixed(1);
                    update_ai_status('loading', `${pct}% (${loadedMb} / ${totalMb} Mo)`);
                } else {
                    update_ai_status('loading', `${pct}%`);
                }
            }
        });

        p2p_host.setAiModerator((text) => window.TicketAI.moderate(text));
        ai_enabled = true;
        await p2p_host.updateSettings({ aiEnabled: true });
        update_ai_status('ready');
        notif('Modération IA locale prête !', 'success');
    } catch (err) {
        console.error('AI init error:', err);
        ai_enabled = false;
        p2p_host.setAiModerator(null);
        if (ui_elements.aiToggle) ui_elements.aiToggle.checked = false;
        await p2p_host.updateSettings({ aiEnabled: false }).catch(() => {});
        update_ai_status('error');
        notif('Impossible de charger le modèle IA local.', 'error');
    } finally {
        ai_loading = false;
        if (ui_elements.aiToggle) ui_elements.aiToggle.disabled = false;
    }
}

function render_room_qr() {
    const container = ui_elements['qrcode-container'];
    if (!container || qr_instance) return;

    const share_url = get_share_url();
    const roomcode_text = document.querySelector('#copyText');
    if (roomcode_text) {
        roomcode_text.textContent = room_code;
        roomcode_text.addEventListener('click', () => {
            navigator.clipboard.writeText(share_url)
                .then(() => show_copy_feedback(roomcode_text, room_code, t_or('common.copied', 'Copié !')))
                .catch(() => {});
        });
    }

    if (typeof QRCodeStyling === 'undefined') return;

    qr_instance = new QRCodeStyling({
        width: 250,
        height: 250,
        type: "canvas",
        data: share_url,
        margin: 0,
        qrOptions: { typeNumber: "0", mode: "Byte", errorCorrectionLevel: "Q" },
        dotsOptions: { type: "extra-rounded", color: "#000000" },
        backgroundOptions: { color: "transparent" },
        image: "data:image/png;base64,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",
        cornersSquareOptions: { type: "extra-rounded", color: "#000000" }
    });

    qr_instance.append(container);
}

function start_dots(idx) {
    if (dot_interval) clearInterval(dot_interval);
    const txt = document.getElementById(`prog-txt-${idx}`);
    if (!txt) return;

    const base = t_or('js_dynamic.processing', 'traitement');
    const states = [`${base}.`, `${base}..`, `${base}...`];
    let i = 0;
    txt.textContent = states[0];
    txt.style.fontSize = '0.8em';

    dot_interval = setInterval(() => {
        i = (i + 1) % states.length;
        txt.textContent = states[i];
    }, 500);
}

function stop_dots() {
    if (dot_interval) {
        clearInterval(dot_interval);
        dot_interval = null;
    }
}

const copy_feedback_timers = new WeakMap();

function show_copy_feedback(element, original_text, success_text = t_or('common.copied', 'Copié !')) {
    if (!element) return;
    const prev = copy_feedback_timers.get(element);
    if (prev) {
        clearTimeout(prev.timer);
    } else {
        //preserve initial label across rapid clicks
        element.dataset.origCopyText = original_text;
    }
    const baseText = element.dataset.origCopyText ?? original_text;
    element.textContent = success_text;
    const timer = setTimeout(() => {
        element.textContent = baseText;
        delete element.dataset.origCopyText;
        copy_feedback_timers.delete(element);
    }, 2000);
    copy_feedback_timers.set(element, { timer });
}

function toggle_overlay(id, show) {
    const el = ui_elements[id] || document.getElementById(id);
    if (el) el.style.display = show ? "flex" : "none";
}

function close_all_overlays() {
    document.querySelectorAll('.menu-overlay').forEach(el => {
        if (el.id === 'loginOverlay' && !is_admin && (csv_mode || force_name_mode) && !student_name) return;
        if (el.id === 'download-modal') {
            el.classList.add('hidden');
            current_modal_deposit_id = null;
            return;
        }
        el.style.display = "none";
    });
}

function show_closed_overlay({ title = null, message = null, allowRetry = true } = {}) {
    const overlay = document.getElementById('noFoundOverlay');
    if (!overlay) return;
    overlay.querySelectorAll('.closed-custom-msg').forEach(el => el.remove());

    const h1 = overlay.querySelector('h1');
    const h2 = overlay.querySelector('h2');
    const p = overlay.querySelector('p');
    const retryBtn = document.getElementById('retryConect');

    if (h1) {
        if (title) {
            h1.textContent = title;
        } else {
            const defTitle = window.localeManager?.translate('overlays.closed_group.title');
            h1.textContent = (defTitle && defTitle !== 'overlays.closed_group.title') ? defTitle : 'Groupe fermé';
        }
    }

    if (h2) {
        h2.style.display = message ? 'none' : '';
    }

    if (p) {
        if (message) {
            p.textContent = message;
        } else {
            const defMsg = window.localeManager?.translate('overlays.closed_group.reasons');
            p.innerHTML = (defMsg && defMsg !== 'overlays.closed_group.reasons')
                ? escape_html(defMsg).replace(/\n/g, '<br>')
                : '- Vérifiez votre connexion<br>- Vérifiez avec le propriétaire du groupe s\'il a fermé le groupe';
        }
    } else if (message) {
        const inputBox = overlay.querySelector('.input');
        const footer = overlay.querySelector('.overlay-footer');
        if (inputBox) {
            const note = create_tag('p', 'closed-custom-msg', escape_html(message), {
                margin: '20px 0', opacity: '0.75', textAlign: 'center'
            });
            if (footer) inputBox.insertBefore(note, footer);
            else inputBox.appendChild(note);
        }
    }

    if (retryBtn) {
        retryBtn.style.display = allowRetry ? 'flex' : 'none';
    }

    toggle_overlay('noFoundOverlay', true);
}

function show_connection_error() {
    show_closed_overlay({ allowRetry: true });
}

function t_or(key, fallback) {
    const val = window.localeManager ? window.localeManager.translate(key) : null;
    return (val && val !== key) ? val : fallback;
}

function stop_ping_alert() {
    if (ping_alert_state.autoTimer) {
        clearTimeout(ping_alert_state.autoTimer);
        ping_alert_state.autoTimer = null;
    }
    ping_alert_state.soundTimers.forEach((id) => clearTimeout(id));
    ping_alert_state.soundTimers = [];

    if (ping_alert_state.ctx) {
        try {
            ping_alert_state.ctx.close();
        } catch (_) {}
        ping_alert_state.ctx = null;
    }

    if (ping_alert_state.keyHandler) {
        document.removeEventListener('keydown', ping_alert_state.keyHandler);
        ping_alert_state.keyHandler = null;
    }

    const existing = document.getElementById('pingAlertOverlay');
    if (existing) existing.remove();
}

function play_ping_chime() {
    const savedVolume = localStorage.getItem('savedVolume');
    const parsedVol = Number.parseInt(savedVolume ?? '70', 10);
    const vol = savedVolume === '0' ? 0 : Math.max(0.5, Math.min(1, (Number.isFinite(parsedVol) ? parsedVol : 70) / 100));
    if (vol === 0) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
        try {
            if (!ping_alert_state.ctx || ping_alert_state.ctx.state === 'closed') {
                ping_alert_state.ctx = new AudioCtx();
            }
            const ctx = ping_alert_state.ctx;
            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }

            const notes = [
                { freq: 880, offset: 0, dur: 0.14 },
                { freq: 1174.66, offset: 0.15, dur: 0.22 },
                { freq: 880, offset: 0.42, dur: 0.14 },
                { freq: 1174.66, offset: 0.57, dur: 0.25 }
            ];

            notes.forEach(({ freq, offset, dur }) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, ctx.currentTime + offset);
                gain.gain.setValueAtTime(0.001, ctx.currentTime + offset);
                gain.gain.exponentialRampToValueAtTime(0.28 * vol, ctx.currentTime + offset + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + offset + dur);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(ctx.currentTime + offset);
                osc.stop(ctx.currentTime + offset + dur + 0.02);
            });
            return;
        } catch (err) {
            console.warn('Web Audio ping fallback:', err);
        }
    }

    const audio = new Audio('./assets/sound/success.mp3');
    audio.volume = vol;
    audio.play().catch(() => {});
}

function trigger_ping_alert() {
    stop_ping_alert();

    if (navigator.vibrate) {
        try {
            navigator.vibrate([250, 120, 250, 120, 250]);
        } catch (_) {}
    }

    play_ping_chime();
    ping_alert_state.soundTimers.push(setTimeout(play_ping_chime, 1800));
    ping_alert_state.soundTimers.push(setTimeout(play_ping_chime, 3600));

    const overlay = create_tag('div', 'ping-flash-overlay');
    overlay.id = 'pingAlertOverlay';

    const title = t_or('overlays.members.ping_title', 'Le professeur vous appelle !');
    const subtitle = t_or('overlays.members.ping_subtitle', 'Votre écran clignote pour signaler votre poste.');
    const dismissLabel = t_or('overlays.members.ping_dismiss', "C'est moi ! (Arrêter)");

    const card = create_tag('div', 'ping-flash-card', `
        <img class="ping-flash-icon" src="./assets/icon/png/airwave.png" alt="Ping">
        <h1>${escape_html(title)}</h1>
        <p>${escape_html(subtitle)}</p>
        <a class="button-text" href="#" id="dismissPingAlert" style="width: auto; padding: 0 32px; margin-top: 8px; background-color: #9ecaff;">
            <img class="icon" src="./assets/icon/png/check.png" alt="">
            <span class="text">${escape_html(dismissLabel)}</span>
        </a>
    `);

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const dismissBtn = document.getElementById('dismissPingAlert');
    if (dismissBtn) {
        dismissBtn.onclick = (e) => {
            e.preventDefault();
            stop_ping_alert();
        };
    }

    ping_alert_state.keyHandler = (e) => {
        const tag = document.activeElement?.tagName;
        if (e.key === 'Escape') {
            e.preventDefault();
            stop_ping_alert();
        } else if ((e.key === ' ' || e.key === 'Enter') && tag !== 'INPUT' && tag !== 'TEXTAREA') {
            e.preventDefault();
            stop_ping_alert();
        }
    };
    document.addEventListener('keydown', ping_alert_state.keyHandler);

    ping_alert_state.autoTimer = setTimeout(stop_ping_alert, 7000);
}

function render_members_modal() {
    if (!is_admin || !p2p_host) return;

    members_data = p2p_host.getMembersList();

    const listEl = ui_elements.membersList || document.getElementById('membersList');
    const absentSec = ui_elements.membersAbsentSection || document.getElementById('membersAbsentSection');
    const absentListEl = ui_elements.membersAbsentList || document.getElementById('membersAbsentList');
    const bannedSec = ui_elements.membersBannedSection || document.getElementById('membersBannedSection');
    const bannedListEl = ui_elements.membersBannedList || document.getElementById('membersBannedList');
    const onlineBadge = ui_elements.membersOnlineBadge || document.getElementById('membersOnlineBadge');
    const absentBadge = ui_elements.membersAbsentBadge || document.getElementById('membersAbsentBadge');
    const bannedBadge = ui_elements.membersBannedBadge || document.getElementById('membersBannedBadge');
    const searchEl = ui_elements.membersSearchInput || document.getElementById('membersSearchInput');

    if (!listEl) return;

    const query = window.TicketP2P.normalizeText(searchEl ? searchEl.value : '');
    const connected = members_data.connected || [];
    const banned = members_data.banned || [];
    const csvAbsent = members_data.csvAbsent || [];

    if (onlineBadge) {
        onlineBadge.textContent = `${connected.length} connecté${connected.length > 1 ? 's' : ''}`;
    }
    if (absentBadge) {
        if (csv_mode) {
            absentBadge.style.display = 'inline-flex';
            absentBadge.textContent = `${csvAbsent.length} absent${csvAbsent.length > 1 ? 's' : ''}`;
        } else {
            absentBadge.style.display = 'none';
        }
    }
    if (bannedBadge) {
        if (banned.length > 0) {
            bannedBadge.style.display = 'inline-flex';
            bannedBadge.textContent = `${banned.length} banni${banned.length > 1 ? 's' : ''}`;
        } else {
            bannedBadge.style.display = 'none';
        }
    }

    const filteredConnected = query
        ? connected.filter((m) => window.TicketP2P.normalizeText(m.displayName).includes(query))
        : connected;

    listEl.innerHTML = '';
    if (filteredConnected.length === 0) {
        const emptyText = t_or('overlays.members.empty', '<Aucun élève connecté>');
        listEl.appendChild(create_tag('div', 'members-empty', escape_html(emptyText)));
    } else {
        const pingTxt = t_or('overlays.members.ping', 'Ping');
        const kickTxt = t_or('overlays.members.kick', 'Kick');
        const banTxt = t_or('overlays.members.ban', 'Ban');

        filteredConnected.forEach((m) => {
            const card = create_tag('div', 'member-card');
            const metaText = `${m.activeTickets} ticket${m.activeTickets > 1 ? 's' : ''} en cours • ${m.totalTickets} au total`;

            const info = create_tag('div', 'member-info', `
                <span class="member-status-dot"></span>
                <div class="member-text-stack">
                    <span class="member-name" title="${escape_html(m.displayName)}">${escape_html(m.displayName)}</span>
                    <span class="member-meta">${escape_html(metaText)}</span>
                </div>
            `);

            const actions = create_tag('div', 'member-actions');

            const pingBtn = create_tag('button', 'member-action-btn member-btn-ping',
                `<img src="./assets/icon/png/airwave.png" alt=""><span>${escape_html(pingTxt)}</span>`
            );
            pingBtn.title = 'Faire sonner et clignoter son écran';
            pingBtn.onclick = () => {
                const ok = p2p_host.pingUser(m.userId);
                if (ok) {
                    const labelSpan = pingBtn.querySelector('span');
                    if (labelSpan) labelSpan.textContent = 'Pingué !';
                    setTimeout(() => {
                        if (labelSpan) labelSpan.textContent = pingTxt;
                    }, 1500);
                    notif(`Ping envoyé à ${m.displayName}`, 'info');
                } else {
                    notif(`${m.displayName} n'est plus connecté.`, 'error');
                }
            };

            const kickBtn = create_tag('button', 'member-action-btn member-btn-kick',
                `<img src="./assets/icon/png/logout.png" alt=""><span>${escape_html(kickTxt)}</span>`
            );
            kickBtn.title = 'Exclure temporairement de la salle';
            kickBtn.onclick = () => {
                if (!confirm(`Exclure "${m.displayName}" de la salle ?`)) return;
                p2p_host.kickUser(m.userId);
                notif(`${m.displayName} a été exclu.`, 'info');
            };

            const banBtn = create_tag('button', 'member-action-btn member-btn-ban',
                `<img src="./assets/icon/png/cross.png" alt=""><span>${escape_html(banTxt)}</span>`
            );
            banBtn.title = 'Bannir définitivement de cette salle';
            banBtn.onclick = async () => {
                if (!confirm(`Bannir "${m.displayName}" de cette salle ?\nCet élève ne pourra plus rejoindre la salle.`)) return;
                await p2p_host.banUser(m.userId, m.displayName);
                notif(`${m.displayName} a été banni.`, 'info');
            };

            actions.appendChild(pingBtn);
            actions.appendChild(kickBtn);
            actions.appendChild(banBtn);
            card.appendChild(info);
            card.appendChild(actions);
            listEl.appendChild(card);
        });
    }

    if (absentSec && absentListEl) {
        const filteredAbsent = query
            ? csvAbsent.filter((n) => window.TicketP2P.normalizeText(n).includes(query))
            : csvAbsent;
        if (csv_mode && filteredAbsent.length > 0) {
            absentSec.style.display = 'block';
            absentListEl.innerHTML = '';
            filteredAbsent.forEach((name) => {
                const card = create_tag('div', 'member-card');
                card.style.opacity = '0.75';
                card.innerHTML = `
                    <div class="member-info">
                        <span class="member-status-dot absent"></span>
                        <div class="member-text-stack">
                            <span class="member-name">${escape_html(name)}</span>
                            <span class="member-meta">Absent (CSV)</span>
                        </div>
                    </div>
                `;
                absentListEl.appendChild(card);
            });
        } else {
            absentSec.style.display = 'none';
            absentListEl.innerHTML = '';
        }
    }

    if (bannedSec && bannedListEl) {
        const filteredBanned = query
            ? banned.filter((b) => window.TicketP2P.normalizeText(b.name).includes(query))
            : banned;
        if (filteredBanned.length > 0) {
            bannedSec.style.display = 'block';
            bannedListEl.innerHTML = '';
            const unbanTxt = t_or('overlays.members.unban', 'Débannir');

            filteredBanned.forEach((b) => {
                const card = create_tag('div', 'member-card');
                const info = create_tag('div', 'member-info', `
                    <span class="member-status-dot banned"></span>
                    <div class="member-text-stack">
                        <span class="member-name">${escape_html(b.name || 'Élève')}</span>
                        <span class="member-meta">Banni</span>
                    </div>
                `);

                const actions = create_tag('div', 'member-actions');
                const unbanBtn = create_tag('button', 'member-action-btn member-btn-unban',
                    `<img src="./assets/icon/png/check.png" alt=""><span>${escape_html(unbanTxt)}</span>`
                );
                unbanBtn.onclick = async () => {
                    await p2p_host.unbanUser(b.userId);
                    notif(`${b.name || 'Élève'} a été débanni.`, 'success');
                };

                actions.appendChild(unbanBtn);
                card.appendChild(info);
                card.appendChild(actions);
                bannedListEl.appendChild(card);
            });
        } else {
            bannedSec.style.display = 'none';
            bannedListEl.innerHTML = '';
        }
    }
}

function sanitize_disk_filename(name) {
    return String(name || 'fichier').replace(/[\\/:*?"<>|]/g, '_');
}

function get_deposit_file_download_name(file) {
    const original_name = file.originalName || file.name || 'fichier';
    const ext = original_name.includes('.') ? '.' + original_name.split('.').pop() : '';
    const raw_name = file.customName
        ? `${normalize_name_segment(file.customName) || 'fichier'}${ext}`
        : original_name;
    return sanitize_disk_filename(raw_name);
}

async function resolve_unique_dir_filename(dirHandle, desiredName) {
    const dotIdx = desiredName.lastIndexOf('.');
    const base = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName;
    const ext = dotIdx > 0 ? desiredName.slice(dotIdx) : '';

    let candidate = desiredName;
    let counter = 2;
    while (counter < 200) {
        try {
            await dirHandle.getFileHandle(candidate, { create: false });
            candidate = `${base} (${counter})${ext}`;
            counter++;
        } catch (err) {
            return candidate;
        }
    }
    return `${base}_${Date.now()}${ext}`;
}

async function write_blob_to_directory(dirHandle, desiredName, blob) {
    if (!dirHandle) throw new Error('Dossier non sélectionné');
    if (typeof dirHandle.queryPermission === 'function') {
        let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
        if (perm === 'prompt' && typeof dirHandle.requestPermission === 'function') {
            perm = await dirHandle.requestPermission({ mode: 'readwrite' });
        }
        if (perm !== 'granted') {
            throw new Error('Permission d\'écriture refusée sur le dossier');
        }
    }

    const finalName = await resolve_unique_dir_filename(dirHandle, desiredName);
    const fileHandle = await dirHandle.getFileHandle(finalName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return finalName;
}

function reset_live_download_form_ui() {
    pending_live_folder_handle = null;
    if (ui_elements.liveDownloadToggle) {
        ui_elements.liveDownloadToggle.checked = false;
    }
    update_live_download_form_ui();
}

function update_live_download_form_ui() {
    const toggle = ui_elements.liveDownloadToggle;
    const row = ui_elements.liveDownloadFolderRow;
    const pickBtn = ui_elements.pickDepositFolderBtn;
    const label = ui_elements.selectedFolderName;
    const hint = ui_elements.liveDownloadHint;
    if (!toggle || !row) return;

    const active = toggle.checked;
    row.style.display = active ? 'flex' : 'none';
    if (hint) hint.style.display = active ? 'block' : 'none';

    if (supports_dir_picker) {
        if (pickBtn) pickBtn.style.display = 'inline-flex';
        if (label) {
            if (pending_live_folder_handle) {
                label.textContent = `📁 ${pending_live_folder_handle.name}`;
                label.classList.add('active');
            } else {
                label.textContent = 'Aucun dossier sélectionné';
                label.classList.remove('active');
            }
        }
        if (hint) {
            hint.textContent = 'Chaque fichier rendu sera enregistré automatiquement dans ce dossier dès son envoi.';
        }
    } else {
        if (pickBtn) pickBtn.style.display = 'none';
        if (label) {
            label.textContent = 'Téléchargements du navigateur';
            label.classList.add('active');
        }
        if (hint) {
            hint.textContent = 'Votre navigateur ne supporte pas le choix de dossier : les fichiers seront téléchargés automatiquement.';
        }
    }
}

async function handle_live_deposit_file(deposit, fileMeta, encryptedBlob) {
    if (!is_admin || !p2p_host || !deposit || !deposit.liveDownload) return;

    try {
        const blob_clear = await decrypt_blob(encryptedBlob);
        const filename = get_deposit_file_download_name(fileMeta);
        const dirHandle = live_folder_handles.get(deposit.id);

        if (dirHandle) {
            const savedName = await write_blob_to_directory(dirHandle, filename, blob_clear);
            await p2p_host.markFilesDownloaded(deposit.id, [fileMeta.id]);
            notif(`📁 "${savedName}" enregistré dans ${dirHandle.name}`, 'success');
            return;
        }

        if (!supports_dir_picker) {
            const url = URL.createObjectURL(blob_clear);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            await p2p_host.markFilesDownloaded(deposit.id, [fileMeta.id]);
            notif(`📥 "${filename}" téléchargé automatiquement`, 'success');
            return;
        }

        notif(`⚠️ Dossier en direct déconnecté pour "${deposit.name}" — ouvrez le dépôt pour le reconnecter ou télécharger le .zip.`, 'error');
    } catch (err) {
        console.warn('Live deposit save failed:', err);
        notif(`⚠️ Échec de l'enregistrement en direct (${err.message || 'erreur'}). Pensez à télécharger le .zip.`, 'error');
    }
}

async function save_pending_files_to_folder(deposit, dirHandle) {
    if (!deposit || !dirHandle || !Array.isArray(deposit.files)) return 0;
    const pending = deposit.files.filter((f) => f.downloaded !== true);
    if (pending.length === 0) return 0;

    const savedIds = [];
    for (const file of pending) {
        const blob_enc = await get_encrypted_file_blob(file.id);
        const blob_clear = await decrypt_blob(blob_enc);
        const filename = get_deposit_file_download_name(file);
        await write_blob_to_directory(dirHandle, filename, blob_clear);
        savedIds.push(file.id);
    }

    if (savedIds.length > 0 && p2p_host) {
        await p2p_host.markFilesDownloaded(deposit.id, savedIds);
    }
    return savedIds.length;
}

async function download_all_pending_deposits_zip(buttonEl = null) {
    if (!is_admin || !p2p_host) return false;
    const allDeposits = (deposits_list || []).filter((d) => Array.isArray(d.files) && d.files.length > 0);
    if (allDeposits.length === 0) {
        notif('Aucun fichier à télécharger.', 'info');
        return false;
    }

    const originalHtml = buttonEl ? buttonEl.innerHTML : null;
    if (buttonEl) {
        buttonEl.classList.add('button-disabled');
        const txt = buttonEl.querySelector('.text, span');
        if (txt) txt.textContent = 'Préparation du ZIP...';
    }

    try {
        const zip = new JSZip();
        const downloadedByDeposit = new Map();

        for (const dep of allDeposits) {
            const folderName = sanitize_disk_filename(dep.name || 'depot');
            const usedNames = new Set();
            const ids = [];

            for (const file of dep.files) {
                const blob_enc = await get_encrypted_file_blob(file.id);
                const blob_clear = await decrypt_blob(blob_enc);
                let filename = get_deposit_file_download_name(file);

                if (usedNames.has(filename.toLowerCase())) {
                    const dotIdx = filename.lastIndexOf('.');
                    const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
                    const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
                    let k = 2;
                    while (usedNames.has(`${base} (${k})${ext}`.toLowerCase())) k++;
                    filename = `${base} (${k})${ext}`;
                }
                usedNames.add(filename.toLowerCase());

                zip.file(`${folderName}/${filename}`, blob_clear);
                ids.push(file.id);
            }

            if (ids.length > 0) {
                downloadedByDeposit.set(dep.id, ids);
            }
        }

        const content = await zip.generateAsync({ type: 'blob' });
        saveAs(content, `ticket-${room_code}-depots.zip`);

        for (const [depId, ids] of downloadedByDeposit.entries()) {
            await p2p_host.markFilesDownloaded(depId, ids);
        }

        toggle_overlay('unsavedFilesOverlay', false);
        notif('Tous les dépôts ont été téléchargés !', 'success');
        return true;
    } catch (err) {
        console.error('Erreur ZIP global:', err);
        notif('Erreur lors de la création du ZIP.', 'error');
        return false;
    } finally {
        if (buttonEl) {
            buttonEl.classList.remove('button-disabled');
            if (originalHtml !== null) buttonEl.innerHTML = originalHtml;
        }
    }
}

function render_unsaved_warning_modal() {
    if (!is_admin || !p2p_host) return;
    const summary = p2p_host.getUndownloadedSummary();
    const listEl = ui_elements.unsavedDepositsList || document.getElementById('unsavedDepositsList');
    const leadEl = ui_elements.unsavedModalLead || document.getElementById('unsavedModalLead');

    if (leadEl) {
        const count = summary.undownloadedCount;
        leadEl.textContent = `Attention : ${count} fichier${count > 1 ? 's' : ''} déposé${count > 1 ? 's' : ''} par les élèves n'${count > 1 ? 'ont' : 'a'} pas encore été téléchargé${count > 1 ? 's' : ''} (ou n'est pas dans le dernier .zip). Si vous fermez la salle maintenant, ${count > 1 ? 'ils seront perdus' : 'il sera perdu'} !`;
    }

    if (listEl) {
        listEl.innerHTML = '';
        summary.depositsWithPending.forEach((d) => {
            const row = create_tag('div', 'unsaved-deposit-row', `
                <span>${escape_html(d.name)}</span>
                <span>${d.pendingCount} fichier${d.pendingCount > 1 ? 's' : ''} à récupérer</span>
            `);
            listEl.appendChild(row);
        });
    }
}

function update_undownloaded_ui() {
    if (!is_admin || !p2p_host) {
        document.title = 'Ticket';
        return;
    }

    const summary = p2p_host.getUndownloadedSummary();
    const count = summary.undownloadedCount;

    document.title = count > 0 ? `⚠️ (${count} à télécharger) Ticket` : 'Ticket';

    const banner = ui_elements.undownloadedBanner || document.getElementById('undownloadedBanner');
    const bannerTxt = ui_elements.undownloadedBannerText || document.getElementById('undownloadedBannerText');
    if (banner) {
        if (count > 0) {
            banner.style.display = 'flex';
            if (bannerTxt) {
                bannerTxt.textContent = `⚠️ ${count} fichier${count > 1 ? 's' : ''} déposé${count > 1 ? 's' : ''} non téléchargé${count > 1 ? 's' : ''} !`;
            }
        } else {
            banner.style.display = 'none';
        }
    }

    const logoutWarn = ui_elements.logoutUnsavedWarning || document.getElementById('logoutUnsavedWarning');
    const logoutTxt = ui_elements.logoutUnsavedText || document.getElementById('logoutUnsavedText');
    if (logoutWarn) {
        if (count > 0) {
            logoutWarn.style.display = 'block';
            if (logoutTxt) {
                const names = summary.depositsWithPending.map((d) => `${d.name} (${d.pendingCount})`).join(', ');
                logoutTxt.textContent = `Il reste ${count} fichier${count > 1 ? 's' : ''} non téléchargé${count > 1 ? 's' : ''} (${names}). Téléchargez le .zip avant de fermer la salle !`;
            }
        } else {
            logoutWarn.style.display = 'none';
        }
    }

    const unsavedOv = ui_elements.unsavedFilesOverlay || document.getElementById('unsavedFilesOverlay');
    if (unsavedOv && unsavedOv.style.display === 'flex') {
        if (count > 0) {
            render_unsaved_warning_modal();
        } else {
            toggle_overlay('unsavedFilesOverlay', false);
        }
    }
}

function open_download_modal(deposit) {
    current_modal_deposit_id = deposit.id;

    const modal = document.getElementById('download-modal');
    const list = document.getElementById('file-list');
    const dl_all_btn = document.getElementById('download-all');
    const link_folder_btn = document.getElementById('linkLiveFolderBtn');

    const cloud_provider_el = ui_elements.cloudstoragesolution;
    const cloud_account_el = ui_elements.cloudaccount;
    const cloud_path_el = ui_elements.cloudpath;
    const show_cloud_btn = ui_elements.showcloud;

    if (!modal || !list) return;

    modal.style.display = '';

    const activeHandle = live_folder_handles.get(deposit.id);
    if (cloud_provider_el) {
        if (deposit.liveDownload && activeHandle) {
            cloud_provider_el.textContent = `Dossier en direct : 📁 ${activeHandle.name}`;
        } else if (deposit.liveDownload && supports_dir_picker) {
            cloud_provider_el.textContent = `Dossier en direct : déconnecté (${deposit.liveFolderName || 'reconnexion requise'})`;
        } else if (deposit.liveDownload) {
            cloud_provider_el.textContent = 'Téléchargement en direct : automatique (navigateur)';
        } else {
            const p2p_label = window.localeManager
                ? window.localeManager.translate('overlays.download_modal.p2p_storage')
                : 'Stockage : Navigateur du prof (P2P)';
            cloud_provider_el.textContent = p2p_label === 'overlays.download_modal.p2p_storage'
                ? 'Stockage : Navigateur du prof (P2P)'
                : p2p_label;
        }
    }
    if (cloud_account_el) cloud_account_el.style.display = 'none';
    if (cloud_path_el) cloud_path_el.style.display = 'none';
    if (show_cloud_btn) show_cloud_btn.style.display = 'none';

    if (link_folder_btn) {
        if (is_admin && supports_dir_picker) {
            link_folder_btn.style.display = 'flex';
            const span = link_folder_btn.querySelector('.text');
            if (span) {
                span.textContent = activeHandle ? 'Changer dossier' : 'Dossier en direct';
            }
            link_folder_btn.onclick = async (e) => {
                e.preventDefault();
                try {
                    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
                    live_folder_handles.set(deposit.id, handle);
                    await p2p_host.updateDepositLiveConfig(deposit.id, {
                        liveDownload: true,
                        liveFolderName: handle.name
                    });
                    const countSaved = await save_pending_files_to_folder(deposit, handle);
                    if (countSaved > 0) {
                        notif(`📁 ${countSaved} fichier(s) enregistré(s) dans ${handle.name}`, 'success');
                    } else {
                        notif(`📁 Dossier en direct activé : ${handle.name}`, 'success');
                    }
                } catch (err) {
                    if (err && err.name !== 'AbortError') {
                        notif('Impossible d\'accéder au dossier.', 'error');
                    }
                }
            };
        } else {
            link_folder_btn.style.display = 'none';
        }
    }

    list.innerHTML = '';
    const files = deposit.files || [];

    list.style.listStyle = 'none';
    list.style.padding = '0';

    if (files.length === 0) {
        list.innerHTML = '<li style="justify-content:center; opacity:0.5; padding: 20px; text-align:center;">Aucun fichier</li>';
        if (dl_all_btn) dl_all_btn.style.display = 'none';
    } else {
        if (dl_all_btn) dl_all_btn.style.display = 'flex';

        files.forEach(file => {
            const size = ((file.size || 0) / (1024 * 1024)).toFixed(2);
            const original_name = file.originalName || file.name || 'fichier';
            const main_name = file.customName || original_name;
            const sub_info = file.customName ? `${original_name} • ${size} Mo` : `${size} Mo`;
            const status_badge = is_admin
                ? (file.downloaded === true
                    ? '<span class="file-saved-badge">✓ Téléchargé</span>'
                    : '<span class="file-pending-badge">À télécharger</span>')
                : '';

            const li_style = {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px 20px',
                borderRadius: '50px',
                marginBottom: '8px',
                border: '2px solid black',
                background: '#fff',
                color: '#000'
            };

            const li = create_tag('li', '', '', li_style);

            const content_div = create_tag('div', '', `
                <div style="font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:280px;" title="${escape_html(main_name)}">${escape_html(main_name)}${status_badge}</div>
                <div style="font-size:0.8em; opacity:0.6; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:280px;">${escape_html(sub_info)}</div>
            `, { display: 'flex', flexDirection: 'column', overflow: 'hidden', marginRight: '10px' });

            const btn = create_tag('button', 'announcement-download', '<img src="./assets/icon/png/download.png" style="width:20px;">');
            btn.style.flexShrink = '0';

            btn.onclick = async (e) => {
                e.preventDefault();
                btn.disabled = true;
                btn.style.opacity = '0.5';

                try {
                    const dl_name = get_deposit_file_download_name(file);
                    const ok = await handle_file_download(file.id, dl_name);
                    if (ok) {
                        if (is_admin && p2p_host) {
                            await p2p_host.markFilesDownloaded(deposit.id, [file.id]);
                        }

                        const img = btn.querySelector('img');
                        if (img) img.src = './assets/icon/png/download_done.png';

                        setTimeout(() => {
                            if (img) img.src = './assets/icon/png/download.png';
                        }, 5000);
                    }
                } catch (err) {
                    console.error("download error", err);
                } finally {
                    btn.disabled = false;
                    btn.style.opacity = '1';
                }
            };

            li.appendChild(content_div);
            li.appendChild(btn);
            list.appendChild(li);
        });

        if (dl_all_btn) {
            dl_all_btn.classList.remove('button-disabled');
            dl_all_btn.onclick = async (e) => {
                e.preventDefault();
                if (dl_all_btn.classList.contains('button-disabled')) return;
                const originalText = dl_all_btn.innerHTML;
                dl_all_btn.innerHTML = 'Préparation du ZIP...';
                dl_all_btn.classList.add('button-disabled');

                try {
                    const zip = new JSZip();
                    const usedNames = new Set();

                    for (const file of files) {
                        const blob_enc = await get_encrypted_file_blob(file.id);
                        const blob_clear = await decrypt_blob(blob_enc);
                        let filename = get_deposit_file_download_name(file);
                        if (usedNames.has(filename.toLowerCase())) {
                            const dotIdx = filename.lastIndexOf('.');
                            const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
                            const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
                            let k = 2;
                            while (usedNames.has(`${base} (${k})${ext}`.toLowerCase())) k++;
                            filename = `${base} (${k})${ext}`;
                        }
                        usedNames.add(filename.toLowerCase());
                        zip.file(filename, blob_clear);
                    }

                    const content = await zip.generateAsync({ type: "blob" });
                    saveAs(content, `depot-${sanitize_disk_filename(deposit.name || 'fichiers')}.zip`);

                    if (is_admin && p2p_host) {
                        await p2p_host.markFilesDownloaded(deposit.id, files.map((f) => f.id));
                    }
                } catch (err) {
                    console.error("Erreur ZIP:", err);
                    notif(t_or('notifications.zip_error', 'Erreur lors de la création du ZIP via le navigateur.'), 'error');
                } finally {
                    dl_all_btn.innerHTML = originalText;
                    dl_all_btn.classList.remove('button-disabled');
                }
            };
        }
    }

    modal.classList.remove('hidden');
}

function setup_download_modal_listeners() {
    const modal = document.getElementById('download-modal');
    const close_btn = document.getElementById('close-modal');

    if (close_btn && modal) {
        close_btn.onclick = (e) => {
            e.preventDefault();
            modal.classList.add('hidden');
            current_modal_deposit_id = null;
        };
    }

    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.classList.add('hidden');
                current_modal_deposit_id = null;
            }
        });
    }
}

async function init_app() {
    init_ui();
    hide_server_only_ui();

    await init_crypto(room_code);

    try {
        const res = await fetch(`./assets/filter.json?cb=${Date.now()}`);
        const data = await res.json();
        banned_terms = data.banned_terms || [];
    } catch (e) {
        console.error("Filter load error", e);
    }

    document.body.classList.add('loaded');
    const code_span = document.querySelector('#codebutton .text');
    if (code_span) code_span.textContent = room_code;

    render_room_qr();
    setup_event_listeners();

    is_host_mode = !force_guest && window.TicketDB.isHostedRoom(room_code, user_id);

    if (is_host_mode) {
        update_logout_host_message();
        p2p_host = new window.TicketP2P.P2PHost(room_code, user_id, banned_terms, {
            onHostReady: (state) => {
                set_admin_mode(true);
                apply_room_state(state, false);
                notif(`Salle hébergée en P2P (${room_code})`, 'success');
                if (state.aiEnabled) {
                    enable_host_ai();
                }
            },
            onStateChange: (state) => {
                apply_room_state(state, true);
            },
            onPresenceChange: (count) => {
                connected_count = count;
                const settings_users = document.getElementById('user_count');
                if (settings_users) settings_users.textContent = connected_count;
            },
            onMembersChange: (members) => {
                members_data = members;
                const membersOv = ui_elements.membersOverlay || document.getElementById('membersOverlay');
                if (membersOv && membersOv.style.display === 'flex') {
                    render_members_modal();
                }
            },
            onDepositFileReceived: (deposit, fileMeta, encryptedBlob) => {
                handle_live_deposit_file(deposit, fileMeta, encryptedBlob);
            },
            onHostError: (err) => {
                console.error('Host startup error:', err);
                notif('Impossible d\'héberger la salle P2P.', 'error');
                show_connection_error();
            }
        });

        try {
            await p2p_host.start();
        } catch (err) {
            console.error('Host init failed:', err);
            notif('Erreur lors du démarrage de la salle.', 'error');
            show_connection_error();
        }
    } else {
        p2p_client = new window.TicketP2P.P2PClient(room_code, user_id, student_name, {
            onStateSync: (state) => {
                toggle_overlay('noFoundOverlay', false);
                set_admin_mode(false);
                apply_room_state(state, true);
            },
            onPresenceUpdate: (count) => {
                connected_count = count;
                const settings_users = document.getElementById('user_count');
                if (settings_users) settings_users.textContent = connected_count;
            },
            onRoomClosed: () => {
                localStorage.removeItem('last_room');
                localStorage.removeItem('last_room_ts');
                show_connection_error();
            },
            onNotFound: () => {
                allow_unload = true;
                localStorage.removeItem('last_room');
                localStorage.removeItem('last_room_ts');
                window.location.href = get_index_url('?error=notfound');
            },
            onConnectionFailed: () => {
                show_connection_error();
            },
            onReconnecting: (attempt) => {
                console.warn(`Reconnexion P2P en cours (${attempt})...`);
            },
            onPing: () => {
                trigger_ping_alert();
            },
            onKicked: (reason) => {
                localStorage.removeItem('last_room');
                localStorage.removeItem('last_room_ts');
                show_closed_overlay({
                    title: t_or('overlays.members.kicked_title', 'Exclu de la salle'),
                    message: reason || 'Vous avez été exclu de la salle par le professeur.',
                    allowRetry: true
                });
            },
            onBanned: (reason) => {
                localStorage.removeItem('last_room');
                localStorage.removeItem('last_room_ts');
                show_closed_overlay({
                    title: t_or('overlays.members.banned_title_alert', 'Accès refusé'),
                    message: reason || 'Vous avez été banni de cette salle par le professeur.',
                    allowRetry: false
                });
            }
        });
        p2p_client.connect();
    }
}

function update_logout_host_message() {
    if (!is_host_mode) return;
    const msgEl = document.querySelector('#logoutOverlay p');
    if (!msgEl) return;
    const translated = window.localeManager
        ? window.localeManager.translate('overlays.logout.host_message')
        : null;
    msgEl.textContent = (translated && translated !== 'overlays.logout.host_message')
        ? translated
        : 'En quittant, vous fermez la salle P2P pour tous les participants.';
}

function apply_room_state(state, external_update = false) {
    if (!state) return;

    if (state.createdAt) {
        const nextStart = new Date(state.createdAt).getTime();
        if (!stats_interval || room_start_time !== nextStart) {
            room_start_time = nextStart;
            start_stats_timer();
        }
    }

    if (typeof state.connectedCount !== 'undefined') {
        connected_count = state.connectedCount;
    }
    const settings_users = document.getElementById('user_count');
    if (settings_users) settings_users.textContent = connected_count;

    if (state.maxTickets) {
        max_tickets = state.maxTickets;
        const radio = document.querySelector(`input[name="SliderCount"][value="${state.maxTickets}"]`);
        if (radio) radio.checked = true;
    }

    ai_enabled = Boolean(state.aiEnabled);
    if (ui_elements.aiToggle && !ai_loading) {
        ui_elements.aiToggle.checked = ai_enabled;
    }
    if (!ai_loading) {
        const aiReady = window.TicketAI && window.TicketAI.getStatus() === 'ready';
        update_ai_status(ai_enabled && aiReady ? 'ready' : 'idle');
    }

    csv_mode = Boolean(state.hasCsv);
    force_name_mode = Boolean(state.forceName);
    if (state.csvFileName) {
        current_csv_name = state.csvFileName;
        localStorage.setItem('my_csv_name', current_csv_name);
    }

    const fnToggle = ui_elements.forceNameToggle;
    const csvWrapper = document.getElementById('csvWrapper');
    if (fnToggle) {
        if (csv_mode) {
            fnToggle.checked = true;
            fnToggle.disabled = true;
            fnToggle.parentElement.style.opacity = '0.5';
            fnToggle.parentElement.title = t_or('js_dynamic.csv_managed', 'Géré par le fichier CSV');
            if (csvWrapper) csvWrapper.classList.add('open');
        } else {
            fnToggle.checked = force_name_mode;
            fnToggle.disabled = false;
            fnToggle.parentElement.style.opacity = '1';
            fnToggle.parentElement.title = "";
            if (csvWrapper) csvWrapper.classList.toggle('open', force_name_mode);
        }
    }

    if (is_admin) {
        setup_csv_settings();
        if (state.members) {
            members_data = state.members;
        }
        const membersOv = ui_elements.membersOverlay || document.getElementById('membersOverlay');
        if (membersOv && membersOv.style.display === 'flex') {
            render_members_modal();
        }
    }

    tickets_list = Array.isArray(state.tickets) ? state.tickets : [];
    announcements_list = Array.isArray(state.announcements) ? state.announcements : [];
    deposits_list = Array.isArray(state.deposits) ? state.deposits : [];

    if (!is_admin && !(csv_mode || force_name_mode)) {
        toggle_overlay('loginOverlay', false);
        toggle_overlay('issueNameOverlay', false);
    } else if (!is_admin && (csv_mode || force_name_mode) && !student_name) {
        const overlay = document.getElementById('loginOverlay');
        const issueOverlay = document.getElementById('issueNameOverlay');
        if (overlay && overlay.style.display !== 'flex' && (!issueOverlay || issueOverlay.style.display !== 'flex')) {
            start_login_flow();
        }
        return;
    }

    update_storage_ui();
    render_announcements();
    render_tickets_from_state(external_update);
    update_undownloaded_ui();

    if (current_modal_deposit_id) {
        const updated_dep = deposits_list.find(d => d.id === current_modal_deposit_id);
        if (updated_dep) {
            open_download_modal(updated_dep);
        } else {
            const modal = document.getElementById('download-modal');
            if (modal) modal.classList.add('hidden');
            current_modal_deposit_id = null;
        }
    }
}

function set_admin_mode(status) {
    if (is_admin === status && document.body.dataset.initDone === "true") return;

    is_admin = status;
    document.body.dataset.initDone = "true";

    const { createbutton, name, infos, formOverlay, fileUploadContainer, adminSettingsSection, adminTypeSelector } = ui_elements;

    if (adminTypeSelector) adminTypeSelector.style.display = is_admin ? 'flex' : 'none';
    if (adminSettingsSection) adminSettingsSection.style.display = is_admin ? 'block' : 'none';
    if (fileUploadContainer) fileUploadContainer.style.display = is_admin ? 'flex' : 'none';

    const membersBtn = ui_elements.openMembersBtn || document.getElementById('openMembersBtn');
    if (membersBtn) {
        membersBtn.classList.toggle('members-badge-admin', is_admin);
        membersBtn.title = is_admin ? 'Voir et gérer les élèves' : '';
    }

    setup_csv_settings();
    apply_role_form_labels();

    if (is_admin) {
        pending_files = [];
        render_pending_files();
    }
}

function apply_role_form_labels() {
    const { createbutton, name, infos, formOverlay, fileUploadContainer, liveDownloadSection } = ui_elements;
    if (!formOverlay || !createbutton) return;

    const title = formOverlay.querySelector('h1');
    const btn_text = createbutton.querySelector('.text');

    if (is_admin) {
        const currentType = document.querySelector('input[name="AdminType"]:checked')?.value || 'message';
        if (btn_text) btn_text.textContent = t_or('js_dynamic.new_message', 'Nouveau message');
        if (name) {
            name.placeholder = currentType === 'depot'
                ? t_or('js_dynamic.deposit_name_placeholder', 'Nom du dépôt')
                : t_or('overlays.create_ticket.message_placeholder', 'Message');
        }
        if (infos) infos.style.display = 'none';
        if (title) {
            title.textContent = currentType === 'depot'
                ? t_or('js_dynamic.new_deposit', 'Nouveau dépôt')
                : t_or('js_dynamic.new_message', 'Nouveau message');
        }
        if (fileUploadContainer) {
            fileUploadContainer.style.display = currentType === 'depot' ? 'none' : 'flex';
        }
        if (liveDownloadSection) {
            liveDownloadSection.style.display = currentType === 'depot' ? 'block' : 'none';
        }
    } else {
        if (btn_text) btn_text.textContent = t_or('room.new_ticket', 'Nouveau ticket');
        if (name) {
            name.placeholder = t_or('overlays.create_ticket.name_placeholder', 'Nom');
        }
        if (infos) infos.style.display = 'block';
        if (title) title.textContent = t_or('overlays.create_ticket.title', 'Nouveau ticket');
        if (fileUploadContainer) fileUploadContainer.style.display = 'none';
        if (liveDownloadSection) liveDownloadSection.style.display = 'none';
    }
}

function setup_admin_type_listener() {
    document.querySelectorAll('input[name="AdminType"]').forEach(radio => {
        radio.addEventListener('change', () => {
            apply_role_form_labels();
        });
    });
}

function start_login_flow() {
    toggle_overlay('loginOverlay', true);
    setTimeout(() => ui_elements.loginName?.focus(), 50);
}

async function handle_login_submit() {
    const input = ui_elements.loginName;
    const val = input ? input.value.trim() : '';
    if (!val) return;

    if (force_name_mode && !csv_mode) {
        if (val.length < 2) return notif("Nom trop court.", "error");
        await complete_login(val);
        return;
    }

    try {
        const res = await p2p_client.checkName(val);

        if (!res || res.status === 'none') {
            notif("Nom introuvable dans la liste.", "error");
        } else if (res.status === 'found') {
            await complete_login(res.name);
        } else if (res.status === 'multiple') {
            toggle_overlay('loginOverlay', false);
            show_name_choices(res.options);
        }
    } catch (e) {
        notif("Erreur vérification: " + e.message, "error");
    }
}

function show_name_choices(options) {
    const container = ui_elements.nameChoicesContainer;
    if (!container) return;
    container.innerHTML = '';

    options.forEach(name_opt => {
        const btn = create_tag('a', 'button-text', `<span class="text">${escape_html(name_opt)}</span>`, {
            justifyContent: 'center', padding: '0', minHeight: '45px', margin: '0'
        });

        btn.onclick = async (e) => {
            e.preventDefault();
            await complete_login(name_opt);
            toggle_overlay('issueNameOverlay', false);
        };
        container.appendChild(btn);
    });

    toggle_overlay('issueNameOverlay', true);
}

async function complete_login(validated_name) {
    student_name = validated_name;
    sessionStorage.setItem('student_name_cache', student_name);
    toggle_overlay('loginOverlay', false);

    if (p2p_client) {
        p2p_client.setName(validated_name).catch((e) => console.warn('setName failed:', e));
    }

    update_storage_ui();
    render_announcements();
    render_tickets_from_state(false);
}

function render_tickets_from_state(external_update = false) {
    const current_ids = new Set(tickets_list.map(t => t.id));
    let new_id = null;

    if (external_update) {
        for (const id of current_ids) {
            if (!last_ticket_ids.has(id)) {
                new_id = id;
                break;
            }
        }
    }
    last_ticket_ids = current_ids;

    const active = tickets_list.filter(t => t.etat === "en cours");
    const history = tickets_list.filter(t => t.etat !== "en cours");

    update_ticket_container('right', active, new_id, true);
    update_ticket_container('subdiv', history, new_id, false);
}

function update_ticket_container(container_id, list, new_id, is_active) {
    const container = ui_elements[container_id];
    if (!container) return;

    container.querySelectorAll(is_active ? '.during' : '.history').forEach(el => el.remove());
    container.querySelector('.empty-message')?.remove();

    if (list.length === 0) {
        const emptyText = is_active
            ? t_or('room.empty_active', '<Aucun ticket actif>')
            : t_or('room.empty_history', '<Aucun ticket fermé>');
        const msg = create_tag('div', 'empty-message', escape_html(emptyText));
        container.appendChild(msg);
        return;
    }

    list.forEach(t => {
        const div = create_tag('div', is_active ? "during" : "history");
        div.id = t.id;

        if (t.couleur?.includes('gradient')) div.style.backgroundImage = t.couleur;
        else div.style.backgroundColor = t.couleur || "#cdcdcd";

        if (t.id === new_id) {
            div.classList.add('add');
            setTimeout(() => div.classList.remove('add'), animation_delay);
        }

        const time_str = t.dateCreation ? new Date(t.dateCreation).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        const can_delete = is_admin || (is_active && t.userId === user_id);
        const delete_btn = can_delete ? `<a class="delete" data-id="${escape_html(t.id)}"><img src="assets/icon/png/delete.png" style="width:22px; height:22px;"></a>` : "";

        if (is_active) {
            let info = `<p id="name">${escape_html(t.nom)}</p>`;
            if (t.description?.trim()) info += `<p id="desc">${escape_html(t.description)}</p>`;
            div.innerHTML = `<div class="checkbox" data-id="${escape_html(t.id)}"></div><div class="info">${info}</div><div class="time"><p id="created">${escape_html(time_str)}</p><p id="remaining">${escape_html(format_time_elapsed(t.dateCreation))}</p></div>${delete_btn}`;
        } else {
            div.innerHTML = `<p class="name">${escape_html(t.nom)}</p><div class="time"><p class="created">${escape_html(time_str)}</p><p class="etat">${escape_html(t.etat)}</p></div>${delete_btn}`;
        }

        const btn = div.querySelector('.delete');
        if (btn) btn.onclick = (e) => handle_ticket_delete(e, t.id);
        container.appendChild(div);
    });
}

async function handle_ticket_delete(e, id) {
    e.stopPropagation();
    const el = e.target.closest('.during, .history');
    if (!el || el.dataset.deleting === '1') return;
    el.dataset.deleting = '1';
    el.classList.add('bounce-reverse');
    el.addEventListener('animationend', async () => {
        try {
            if (is_admin && p2p_host) {
                await p2p_host.deleteTicket(id);
            } else if (p2p_client) {
                await p2p_client.deleteTicket(id);
            }
        } catch (err) {
            delete el.dataset.deleting;
            el.classList.remove('bounce-reverse');
            console.error('Delete ticket error:', err);
            notif(err.message || 'Erreur suppression ticket', 'error');
        }
    }, { once: true });
}

function update_storage_ui() {
    let total_bytes = 0;
    let total_files = 0;

    announcements_list.forEach(a => {
        if (a.files) {
            total_files += a.files.length;
            a.files.forEach(f => total_bytes += (f.size || 0));
        }
    });

    deposits_list.forEach(d => {
        if (d.files) {
            total_files += d.files.length;
            d.files.forEach(f => total_bytes += (f.size || 0));
        }
    });

    const { storageText, storageProgressBar, announcementContainer, fileCountText } = ui_elements;
    const fmt_bytes = format_bytes(total_bytes);

    if (storageText) storageText.textContent = fmt_bytes + ' / ' + format_bytes(max_storage_bytes);
    if (fileCountText) {
        const unit = t_or(
            total_files > 1 ? 'js_dynamic.files_shared' : 'js_dynamic.file_shared',
            `fichier${total_files > 1 ? 's' : ''} partagé${total_files > 1 ? 's' : ''}`
        );
        fileCountText.textContent = `${total_files} ${unit}`;
    }

    const pct = Math.min(100, Math.max(0, (total_bytes / max_storage_bytes) * 100));

    if (storageProgressBar) {
        storageProgressBar.style.width = `${pct.toFixed(2)}%`;
        storageProgressBar.style.borderRightWidth = pct > 0 ? '2px' : '0px';
    }

    if (announcementContainer) {
        if (announcements_list.length === 0 && deposits_list.length === 0) {
            announcementContainer.classList.add('is-empty');
        } else {
            announcementContainer.classList.remove('is-empty');
        }
    }

    const settings_storage = document.getElementById('storage_count');
    if (settings_storage) settings_storage.textContent = fmt_bytes;
}

function render_announcements() {
    const container = ui_elements.announcementArea;
    if (!container) return;
    container.innerHTML = '';
    container.classList.remove('hidden');

    const all_items = [
        ...announcements_list.map(a => ({ ...a, item_type: 'annonce' })),
        ...deposits_list.map(d => ({ ...d, item_type: 'depot' }))
    ].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    const left_container = document.querySelector('.left-container');
    if (left_container) left_container.style.gap = all_items.length === 0 ? '0px' : '';

    all_items.forEach((item, index) => {
        const is_depot = item.item_type === 'depot';
        const wrapper = create_tag('div', 'announcement-wrapper');
        if (is_depot) wrapper.classList.add('depot');

        wrapper.style.setProperty('--i', index);

        const bg = item.color || '#cdcdcd';
        const style = { display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '8px' };
        if (bg.includes('gradient')) style.backgroundImage = bg;
        else style.backgroundColor = bg;

        const msg_div = create_tag('div', 'announcement-item', '', style);
        if (is_depot) msg_div.classList.add('depot-item');

        let user_file = null;
        if (is_depot && !is_admin && item.files) {
            user_file = item.files.find(f => f.userId === user_id);
        }

        const raw_text = is_depot ? `${item.name}` : item.content;
        let content_html = escape_html(raw_text);

        if (user_file) {
            const sentLabel = t_or('js_dynamic.file_sent_by', 'Fichier envoyé : ');
            content_html += `<div style="font-size:0.85em; opacity:0.8; margin-top:4px; font-weight:normal;">${escape_html(sentLabel)}${escape_html(user_file.originalName)}</div>`;
        }

        if (raw_text?.trim() || user_file) {
            let btn_html = '';

            if (is_admin) {
                const delTitle = escape_html(t_or('common.delete', 'Supprimer'));
                if (is_depot) {
                    const file_count = item.files ? item.files.length : 0;
                    const sharedUnit = t_or(
                        file_count > 1 ? 'js_dynamic.files_shared' : 'js_dynamic.file_shared',
                        `fichier${file_count > 1 ? 's' : ''} partagé${file_count > 1 ? 's' : ''}`
                    );
                    const count_txt = `<span style="font-size:0.8em; margin-right:10px; white-space: nowrap; opacity:0.6;">${file_count} ${escape_html(sharedUnit)}</span>`;
                    const dlTitle = escape_html(t_or('common.download', 'Télécharger'));
                    const dl_btn = `<button class="announcement-download" title="${dlTitle}" style="margin-right:5px;"><img src="./assets/icon/png/download.png" alt="DL"></button>`;
                    const del_btn = `<button class="announcement-delete" title="${delTitle}"><img src="./assets/icon/png/delete.png" alt="X"></button>`;
                    btn_html = count_txt + dl_btn + del_btn;
                } else {
                    btn_html = `<button class="announcement-delete" title="${delTitle}"><img src="./assets/icon/png/delete.png" alt="X"></button>`;
                }
            } else if (is_depot) {
                if (user_file) {
                    const delTitle = escape_html(t_or('common.delete', 'Supprimer'));
                    btn_html = `<button class="announcement-delete-file" title="${delTitle}"><img src="./assets/icon/png/delete.png" alt="X"></button>`;
                } else {
                    const addTitle = escape_html(t_or('common.add', 'Ajouter'));
                    btn_html = `<button class="announcement-action-btn" title="${addTitle}"><img src="./assets/icon/png/add.png" alt="+"></button>`;
                }
            }

            const text_row = create_tag('div', '', `
                <div class="announcement-content" style="width:100%;"><span class="announcement-text">${content_html}</span></div>
                <div class="announcement-actions" style="display:flex; align-items:center;">${btn_html}</div>
            `, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' });

            if (is_admin) {
                const delete_btn = text_row.querySelector('.announcement-delete');
                delete_btn.addEventListener('click', (e) => {
                    if (is_depot && item.files && item.files.length > 0) {
                        e.preventDefault();
                        const translatedConfirm = window.localeManager?.translate('js_dynamic.delete_deposit_confirm', { count: item.files.length });
                        const confirm_msg = (translatedConfirm && translatedConfirm !== 'js_dynamic.delete_deposit_confirm')
                            ? translatedConfirm
                            : `Attention !\nCe dépôt contient ${item.files.length} fichier(s).\n\nVoulez-vous vraiment le supprimer définitivement ?`;
                        if (!confirm(confirm_msg)) return;
                        delete_item(e, () => p2p_host.deleteDeposit(item.id), wrapper, true);
                        return;
                    }
                    const action = is_depot
                        ? () => p2p_host.deleteDeposit(item.id)
                        : () => p2p_host.deleteAnnouncement(item.id);
                    delete_item(e, action, wrapper);
                });

                if (is_depot) {
                    const download_btn = text_row.querySelector('.announcement-download');
                    if (download_btn) {
                        download_btn.addEventListener('click', (e) => {
                            e.preventDefault();
                            open_download_modal(item);
                        });
                    }
                }
            } else if (is_depot) {
                if (user_file) {
                    const del_btn = text_row.querySelector('.announcement-delete-file');
                    if (del_btn) {
                        del_btn.addEventListener('click', (e) => {
                            delete_item(e, () => p2p_client.deleteDepositFile(user_file.id), null);
                        });
                    }
                } else {
                    const add_btn = text_row.querySelector('.announcement-action-btn');
                    if (add_btn) add_btn.addEventListener('click', () => open_deposit_overlay(item));
                }
            }
            msg_div.appendChild(text_row);
        }

        if (!is_depot && item.files?.length > 0) {
            const file_container = create_tag('div', '', '', { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' });
            item.files.forEach(file => render_file_item(file, item.id, file_container));
            msg_div.appendChild(file_container);
        }

        wrapper.appendChild(msg_div);
        container.appendChild(wrapper);
    });
}

function normalize_name_segment(str) {
    if (!str) return '';
    const norm = str.normalize('NFD').replace(/\p{Diacritic}/gu, '');
    return norm.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/[\s-]+/g, '_');
}

function open_deposit_overlay(dep) {
    current_deposit_target = dep;
    deposit_pending_file = null;
    const overlay = document.getElementById('depositOverlay');
    const nameInput = document.getElementById('depositCustomName');

    Array.from(document.getElementsByClassName('file-upload-container')).forEach(el => {
        el.style.display = 'block';
    });

    render_deposit_ui();

    if (!overlay) return;
    if (nameInput) nameInput.value = '';
    toggle_overlay('depositOverlay', true);
}

function render_deposit_ui() {
    const list = document.getElementById('depositFilesList');
    if (!list) return;
    list.innerHTML = '';

    if (deposit_pending_file) {
        const file = deposit_pending_file;
        const size = (file.size / (1024 * 1024)).toFixed(2);

        const item = create_tag('div', 'admin-file-item', `
            <div class="file-progress-bar" id="prog-bar-depot"></div>
            <div class="admin-file-info">
                <span class="admin-file-name">${escape_html(file.name)}</span>
                <span class="admin-file-size">${size} Mo</span>
                <span class="file-progress-pct" id="prog-txt-depot"></span>
            </div>
            <button class="admin-file-delete">×</button>
        `);

        item.querySelector('.admin-file-delete').onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            stop_dots();
            deposit_pending_file = null;
            render_deposit_ui();
            const input = document.getElementById('depositFileInput');
            if (input) input.value = '';
        };

        list.appendChild(item);

        const ph = document.querySelector('#depositDropArea .file-placeholder');
        if (ph) ph.style.display = 'none';
    } else {
        const ph = document.querySelector('#depositDropArea .file-placeholder');
        if (ph) ph.style.display = 'block';
    }
}

async function create_deposit(name, color) {
    if (!name || !name.trim()) return notif('Nom du dépôt requis.', 'error');

    const liveDownload = Boolean(ui_elements.liveDownloadToggle?.checked);
    let folderHandle = pending_live_folder_handle;

    if (liveDownload && supports_dir_picker && !folderHandle) {
        try {
            folderHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
            pending_live_folder_handle = folderHandle;
            update_live_download_form_ui();
        } catch (err) {
            return notif('Veuillez choisir un dossier ou désactiver « Télécharger en direct ».', 'info');
        }
    }

    try {
        const dep = await p2p_host.createDeposit({
            name: name.trim(),
            color,
            liveDownload,
            liveFolderName: folderHandle ? folderHandle.name : ''
        });
        if (dep && folderHandle) {
            live_folder_handles.set(dep.id, folderHandle);
        }
        reset_live_download_form_ui();
        notif(liveDownload ? "Dépôt créé avec téléchargement en direct !" : "Dépôt créé avec succès !", "success");
        toggle_overlay('formOverlay', false);
        if (ui_elements.name) ui_elements.name.value = '';
    } catch (e) {
        notif('Erreur création dépôt: ' + (e.message || e), 'error');
    }
}

function setup_deposit_drag_drop() {
    const drop = document.getElementById('depositDropArea');
    const input = document.getElementById('depositFileInput');
    if (!drop || !input) return;

    drop.onclick = (e) => {
        if (e.target.classList.contains('admin-file-delete')) return;
        if (deposit_pending_file) return notif('Un seul fichier autorisé. Supprimez-le pour en changer.', 'info');
        input.click();
    };

    input.onchange = () => {
        if (input.files && input.files[0]) {
            deposit_pending_file = input.files[0];
            render_deposit_ui();
        }
    };

    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(ev => {
        drop.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); }, false);
    });

    drop.addEventListener('dragenter', () => drop.classList.add('drag-over'));
    drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));

    drop.addEventListener('drop', (e) => {
        drop.classList.remove('drag-over');
        const f = e.dataTransfer.files[0];
        if (!f) return;

        if (deposit_pending_file) {
            notif('Un seul fichier autorisé. Supprimez l\'actuel pour remplacer.', 'info');
            return;
        }

        deposit_pending_file = f;
        render_deposit_ui();
    });
}

async function upload_deposit() {
    if (!current_deposit_target) return notif('Dépôt introuvable', "error");
    if (!deposit_pending_file) return notif('Aucun fichier sélectionné', "error");
    if (!p2p_client) return notif('Non connecté à l\'hôte.', "error");

    if (deposit_pending_file.size > window.TicketP2P.MAX_FILE_SIZE) {
        return notif('Fichier trop volumineux (max 50 Mo).', "error");
    }

    const customNameEl = document.getElementById('depositCustomName');
    const customName = customNameEl?.value.trim() || '';

    if (window.TicketP2P.containsBannedTerm(customName, banned_terms)) {
        return notif('Mot interdit détecté (filtre local).', 'error');
    }

    const sendBtn = document.getElementById('depositSend');
    if (sendBtn) sendBtn.classList.add('button-disabled');

    let outNameBase = '';
    if (customName) {
        outNameBase = normalize_name_segment(customName) || 'fichier';
    } else {
        const segmentA = normalize_name_segment(current_deposit_target.name || 'depot') || 'depot';
        const parts = deposit_pending_file.name.split('.');
        const originalBase = parts.length > 1 ? parts.slice(0, -1).join('.') : parts[0];
        const segmentB = normalize_name_segment(originalBase) || 'fichier';
        outNameBase = `${segmentA}.${segmentB}`;
    }

    try {
        const txt = document.getElementById('prog-txt-depot');
        if (txt) txt.textContent = 'Crypto...';

        const enc_blob = await encrypt_file(deposit_pending_file);
        const parts = deposit_pending_file.name.split('.');
        const ext = parts.length > 1 ? parts.pop().replace(/[^a-zA-Z0-9]/g, '') : '';
        const filename = ext ? `${outNameBase}.${ext}` : outNameBase;

        await p2p_client.uploadDepositFile(
            {
                depositId: current_deposit_target.id,
                encryptedBlob: enc_blob,
                originalName: filename,
                customName,
                originalSize: deposit_pending_file.size
            },
            (pct) => {
                const bar = document.getElementById('prog-bar-depot');
                const progTxt = document.getElementById('prog-txt-depot');
                if (bar) bar.style.width = `${pct}%`;
                if (progTxt) {
                    if (pct === 100) start_dots('depot');
                    else progTxt.textContent = `${pct}%`;
                }
            }
        );

        deposit_pending_file = null;
        if (customNameEl) customNameEl.value = '';
        render_deposit_ui();
        toggle_overlay('depositOverlay', false);
        notif("Fichier envoyé avec succès !", "success");
    } catch (e) {
        console.error(e);
        if (e.message && (e.message.includes('already') || e.message.includes('already_deposited'))) {
            notif('Vous avez déjà déposé un fichier pour ce rendu.', 'error');
        } else if (e.message && e.message.includes('bloqué')) {
            close_all_overlays();
            toggle_overlay('reportTicketOverlay', true);
        } else {
            notif('Erreur upload: ' + (e.message || "Erreur inconnue"), 'error');
        }
    } finally {
        stop_dots();
        if (sendBtn) sendBtn.classList.remove('button-disabled');
    }
}

function render_file_item(file, announcement_id, container) {
    const f_name = file.originalName || file.name || 'fichier';
    const ext = f_name.includes('.') ? f_name.split('.').pop().toUpperCase() : 'FILE';
    const size = ((file.size || 0) / 1024 / 1024).toFixed(1);

    const row = create_tag('div', '', '', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0', borderRadius: '4px', fontSize: '0.85em' });
    const left = create_tag('div', '', `
        <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:600;" title="${escape_html(f_name)}">${escape_html(f_name)}</span>
        <span style="opacity:0.7; font-size:0.9em;">(${escape_html(ext)} • ${size} Mo)</span>
    `, { display: 'flex', alignItems: 'center', gap: '6px', overflow: 'hidden' });

    const actions = create_tag('div', '', '', { display: 'flex', alignItems: 'center', gap: '8px' });
    const dl_btn = create_tag('button', 'announcement-action-btn', `<img src="./assets/icon/png/download.png" style="width:18px; height:18px;">`);
    dl_btn.onclick = (e) => { e.preventDefault(); handle_file_download(file.id, f_name); };
    actions.appendChild(dl_btn);

    if (is_admin) {
        const del_btn = create_tag('button', 'announcement-action-btn', `<img src="./assets/icon/png/delete.png" style="width:18px; height:18px;">`);
        del_btn.style.borderColor = '#000000';
        del_btn.onclick = (e) => delete_item(e, () => p2p_host.deleteAnnouncementFile(announcement_id, file.id), row);
        actions.appendChild(del_btn);
    }

    row.appendChild(left); row.appendChild(actions); container.appendChild(row);
}

async function delete_item(e, action_fn, dom_element, skip_confirm = false) {
    e.preventDefault();
    if (!skip_confirm && !confirm(t_or('js_dynamic.delete_confirm', 'Supprimer ?'))) return;
    if (dom_element) dom_element.style.opacity = '0.5';
    try {
        await action_fn();
        if (dom_element) dom_element.remove();
    } catch (err) {
        console.error(err);
        notif("Erreur suppression.", "error");
        if (dom_element) dom_element.style.opacity = '1';
    }
}

async function handle_file_download(file_id, file_name) {
    try {
        const blob_enc = await get_encrypted_file_blob(file_id);
        const blob_clear = await decrypt_blob(blob_enc);
        const url = URL.createObjectURL(blob_clear);
        const a = document.createElement('a');
        a.href = url; a.download = file_name;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return true;
    } catch (e) {
        console.error("Download error", e);
        notif("Erreur lors du téléchargement.", "error");
        return false;
    }
}

function render_pending_files() {
    const list_div = ui_elements.adminFilesList;
    if (!list_div) return;
    list_div.innerHTML = '';
    pending_files.forEach((file, index) => {
        const file_size = (file.size / (1024 * 1024)).toFixed(1);
        const item = create_tag('div', 'admin-file-item', `
            <div class="file-progress-bar" id="prog-bar-${index}"></div>
            <div class="admin-file-info"><span class="admin-file-name">${escape_html(file.name)}</span><span class="admin-file-size">${file_size} Mo</span><span class="file-progress-pct" id="prog-txt-${index}"></span></div>
            <button class="admin-file-delete" data-idx="${index}" title="Retirer">×</button>
        `);
        item.querySelector('.admin-file-delete').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (is_sending) return notif("Upload en cours...", "info");
            pending_files.splice(index, 1);
            render_pending_files();
        });
        list_div.appendChild(item);
    });
}

async function handle_form_submit() {
    if (is_sending) return;
    const name_input = ui_elements.name;
    const infos_input = ui_elements.infos;
    const create_btn = ui_elements.create;
    const name = name_input ? name_input.value.trim() : '';
    const description = infos_input ? infos_input.value.trim() : '';

    if (window.TicketP2P.containsBannedTerm(`${name} ${description}`, banned_terms)) {
        return notif("Mot interdit détecté (filtre local).", "error");
    }

    const color = get_color_from_element(document.querySelector('.color.selected'));

    if (is_admin) {
        const adminType = document.querySelector('input[name="AdminType"]:checked')?.value || 'message';

        if (adminType === 'depot') {
            if (!name) return notif('Nom du dépôt requis.', "error");

            is_sending = true;
            if (create_btn) create_btn.classList.add('button-disabled');
            try {
                await create_deposit(name, color);
            } finally {
                is_sending = false;
                if (create_btn) create_btn.classList.remove('button-disabled');
            }
            return;
        }

        if (!name && pending_files.length === 0) return notif('Message requis.', "error");
        await process_admin_upload(name, color);
        return;
    }

    const final_name = (csv_mode || force_name_mode) ? student_name : name;

    const active_tickets = tickets_list.filter(t => t.etat === "en cours" && t.userId === user_id);
    if (active_tickets.length >= max_tickets) return notif(t_or('notifications.limit_reached', 'Limite atteinte.'), 'error');
    if (!final_name) return notif(t_or('notifications.name_required', 'Nom requis.'), 'error');

    is_sending = true;
    if (create_btn) create_btn.classList.add('button-disabled');

    try {
        await p2p_client.createTicket({
            nom: final_name,
            description,
            couleur: color
        });
        if (!csv_mode && !force_name_mode && name_input) name_input.value = "";
        if (infos_input) infos_input.value = "";
        close_all_overlays();
        notif("Ticket créé avec succès !", "success");
    } catch (e) {
        if (e.message && e.message.includes("bloqué")) {
            toggle_overlay('reportTicketOverlay', true);
        } else {
            notif(e.message || "Erreur de création", "error");
        }
    } finally {
        is_sending = false;
        if (create_btn) create_btn.classList.remove('button-disabled');
    }
}

async function process_admin_upload(content, color) {
    is_sending = true;
    const create_btn = ui_elements.create;
    if (create_btn) create_btn.classList.add('button-disabled');

    try {
        const encryptedFiles = [];
        for (let i = 0; i < pending_files.length; i++) {
            const file = pending_files[i];
            if (file.size > window.TicketP2P.MAX_FILE_SIZE) {
                throw new Error(`Le fichier ${file.name} dépasse 50 Mo.`);
            }
            const txt = document.getElementById(`prog-txt-${i}`);
            const bar = document.getElementById(`prog-bar-${i}`);
            if (txt) txt.textContent = "Crypto...";

            const enc_blob = await encrypt_file(file);
            encryptedFiles.push({
                originalName: file.name,
                size: file.size,
                encryptedBlob: enc_blob
            });

            if (bar) bar.style.width = '100%';
            if (txt) txt.textContent = 'terminé';
        }

        const formatted_color = color.includes('gradient') ? (rgb_to_hex(color) || color) : color;
        await p2p_host.createAnnouncement({
            content,
            color: formatted_color,
            encryptedFiles
        });

        stop_dots();
        close_all_overlays();
        if (ui_elements.name) ui_elements.name.value = "";
        pending_files = [];
        render_pending_files();
        notif("Message publié avec succès !", "success");
    } catch (e) {
        console.error(e);
        notif("Erreur: " + e.message, "error");
        render_pending_files();
    } finally {
        is_sending = false;
        if (create_btn) create_btn.classList.remove('button-disabled');
    }
}

function setup_csv_settings() {
    const btn = ui_elements.csvButton;
    const input = ui_elements.csvInput;
    if (!btn || !input) return;

    const new_btn = btn.cloneNode(true);
    btn.parentNode.replaceChild(new_btn, btn);
    ui_elements.csvButton = new_btn;
    const text_span = new_btn.querySelector('.text');
    if (!text_span) return;

    if (csv_mode) {
        const displayName = current_csv_name || t_or('overlays.settings.csv_file', 'Fichier CSV');
        text_span.style.cssText = "display:flex; justify-content:space-between; align-items:center; width:100%; font-size: 14px;";
        text_span.innerHTML = `<img class="icon" src="assets/icon/png/delete.png" style="width:24px;"><span> ${escape_html(displayName)}</span>`;
    } else {
        new_btn.style.backgroundColor = '';
        text_span.style.cssText = "display:flex; justify-content:space-between; align-items:center; width:100%; font-size: 14px;";
        text_span.innerHTML = `<img class="icon" src="assets/icon/png/add.png" style="width:24px;"><span> ${escape_html(t_or('common.add', 'Ajouter'))}</span>`;
    }

    new_btn.onclick = async (e) => {
        e.preventDefault();
        if (!is_admin || !p2p_host) return;
        if (csv_mode) {
            if (!confirm(t_or('js_dynamic.delete_confirm', 'Supprimer ?'))) return;
            try {
                await p2p_host.clearCsv();
                localStorage.removeItem('my_csv_name');
                current_csv_name = '';
                csv_mode = false;
                force_name_mode = false;
                setup_csv_settings();
            } catch (err) {
                notif(err.message || 'Erreur suppression CSV', 'error');
            }
        } else {
            input.click();
        }
    };

    input.onchange = async () => {
        if (!input.files[0] || !is_admin || !p2p_host) return;
        const file = input.files[0];
        text_span.textContent = "...";

        try {
            const csvText = await file.text();
            await p2p_host.setCsv(csvText, file.name);
            current_csv_name = file.name;
            localStorage.setItem('my_csv_name', current_csv_name);
            csv_mode = true;
            force_name_mode = true;
            setup_csv_settings();
            notif("Liste CSV chargée.", "success");
        } catch (err) {
            notif(err.message || 'Erreur lecture CSV', "error");
            setup_csv_settings();
        }
        input.value = '';
    };
}

function setup_event_listeners() {
    const els = ui_elements;

    if (els.createbutton) els.createbutton.onclick = (e) => {
        e.preventDefault();

        if (!is_admin && (csv_mode || force_name_mode) && student_name) {
            if (els.name) {
                els.name.value = student_name;
                els.name.disabled = true;
                els.name.style.opacity = '0.6';
            }
        } else if (els.name) {
            els.name.disabled = false;
            els.name.style.opacity = '1';
        }

        apply_role_form_labels();
        toggle_overlay("formOverlay", true);
    };

    if (els.create) els.create.onclick = (e) => { e.preventDefault(); handle_form_submit(); };
    if (els.loginEnter) els.loginEnter.onclick = (e) => { e.preventDefault(); handle_login_submit(); };
    if (els.loginName) els.loginName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handle_login_submit();
        }
    });

    document.querySelectorAll('#loginOverlay .logout-exit-btn, #issueNameOverlay .logout-exit-btn, #loginOverlay #Logout, #issueNameOverlay #Logout').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            allow_unload = true;
            if (p2p_client) p2p_client.disconnect();
            localStorage.removeItem('last_room');
            localStorage.removeItem('last_room_ts');
            sessionStorage.removeItem('student_name_cache');
            window.location.href = get_index_url();
        });
    });

    document.getElementById("setting")?.addEventListener('click', (e) => {
        e.preventDefault();
        toggle_overlay("settingsOverlay", true);
        const radio = document.querySelector(`input[name="SliderCount"][value="${max_tickets}"]`);
        if (radio) radio.checked = true;
    });

    document.getElementById("closeSettings")?.addEventListener('click', (e) => { e.preventDefault(); close_all_overlays(); });

    const st_container = els.announcementContainer;
    if (st_container) {
        st_container.onmouseenter = () => {
            if (announcements_list.length > 0 || deposits_list.length > 0) {
                st_container.classList.add('open');
            }
        };
        st_container.onmouseleave = () => st_container.classList.remove('open');
    }

    if (els.copyLink) els.copyLink.onclick = (e) => {
        e.preventDefault();
        navigator.clipboard.writeText(get_share_url())
            .then(() => {
                const labelEl = els.copyLink.querySelector('.text');
                if (labelEl) show_copy_feedback(labelEl, labelEl.textContent);
            })
            .catch(() => {});
    };
    if (els.codebutton) els.codebutton.onclick = (e) => {
        e.preventDefault();
        navigator.clipboard.writeText(room_code)
            .then(() => {
                const labelEl = els.codebutton.querySelector('.text');
                if (labelEl) show_copy_feedback(labelEl, labelEl.textContent, t_or('common.copied', 'Copié'));
            })
            .catch(() => {});
    };

    document.getElementById("right")?.addEventListener("click", async (e) => {
        const checkbox = e.target.closest(".checkbox");
        if (!checkbox || !is_admin || !p2p_host) return;
        const id = checkbox.dataset.id;
        const el = document.getElementById(id);
        if (!el || el.dataset.completing === '1') return;
        el.dataset.completing = '1';
        el.classList.add("moving");
        el.addEventListener("animationend", async () => {
            try {
                await p2p_host.completeTicket(id);
            } catch (err) {
                delete el.dataset.completing;
                el.classList.remove("moving");
            }
        }, { once: true });
    });

    document.querySelectorAll('.menu-overlay').forEach(overlay => {
        overlay.addEventListener('click', (e) => {
            if (e.target !== overlay) return;
            if (overlay.id === 'loginOverlay' && !is_admin && (csv_mode || force_name_mode) && !student_name) return;
            if (overlay.id === 'formOverlay') {
                if (is_sending) return;
                if (pending_files.length > 0) {
                    if (confirm("Fermer et perdre les fichiers ?")) {
                        pending_files = [];
                        render_pending_files();
                    } else return;
                }
                reset_live_download_form_ui();
            }
            close_all_overlays();
        });
    });

    setup_download_modal_listeners();

    document.getElementById("logout")?.addEventListener('click', (e) => {
        e.preventDefault();
        update_logout_host_message();
        update_undownloaded_ui();
        toggle_overlay("logoutOverlay", true);
    });
    document.getElementById("cancelLogout")?.addEventListener('click', (e) => { e.preventDefault(); close_all_overlays(); });
    document.getElementById("confirmLogout")?.addEventListener('click', async (e) => {
        e.preventDefault();
        allow_unload = true;
        if (is_admin && p2p_host) {
            if (window.TicketAI) window.TicketAI.terminate();
            await p2p_host.closeRoom();
        } else if (p2p_client) {
            p2p_client.disconnect();
        }
        localStorage.removeItem('last_room');
        localStorage.removeItem('last_room_ts');
        sessionStorage.removeItem('student_name_cache');
        window.location.href = get_index_url();
    });

    document.querySelectorAll('input[name="SliderCount"]').forEach(radio => {
        radio.addEventListener('change', async (e) => {
            max_tickets = parseInt(e.target.value, 10);
            if (is_admin && p2p_host) {
                await p2p_host.updateSettings({ maxTickets: max_tickets });
            }
        });
    });

    setup_admin_type_listener();

    document.getElementById('depositCancel')?.addEventListener('click', (e) => {
        e.preventDefault();
        toggle_overlay('depositOverlay', false);
        deposit_pending_file = null;
    });
    document.getElementById('depositSend')?.addEventListener('click', (e) => {
        e.preventDefault();
        upload_deposit();
    });
    setup_deposit_drag_drop();

    if (els.aiToggle) els.aiToggle.addEventListener('change', async (e) => {
        if (!is_admin || !p2p_host) {
            e.preventDefault();
            e.target.checked = ai_enabled;
            return notif("Vous n'avez pas la permission.", "error");
        }
        if (e.target.checked) {
            await enable_host_ai();
        } else {
            if (window.TicketAI) window.TicketAI.terminate();
            p2p_host.setAiModerator(null);
            ai_enabled = false;
            await p2p_host.updateSettings({ aiEnabled: false });
            update_ai_status('idle');
        }
    });

    if (els.forceNameToggle) els.forceNameToggle.addEventListener('change', async (e) => {
        if (!is_admin || !p2p_host) {
            e.preventDefault();
            e.target.checked = force_name_mode;
            return notif("Vous n'avez pas la permission.", "error");
        }
        const new_state = e.target.checked;
        try {
            await p2p_host.updateSettings({ forceName: new_state });
            force_name_mode = new_state;
        } catch (err) {
            e.target.checked = !new_state;
            notif("Erreur mise à jour paramètre.", "error");
        }
    });

    document.getElementById('cancelCreate')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (pending_files.length > 0) {
            if (confirm("Annuler et perdre les fichiers ?")) {
                pending_files = [];
                render_pending_files();
            } else {
                return;
            }
        }
        reset_live_download_form_ui();
        close_all_overlays();
    });

    document.getElementById('closeBlocked')?.addEventListener('click', (e) => {
        e.preventDefault();
        close_all_overlays();
    });

    document.getElementById('retryConect')?.addEventListener('click', (e) => {
        e.preventDefault();
        toggle_overlay('noFoundOverlay', false);
        if (is_host_mode) {
            allow_unload = true;
            window.location.reload();
        } else if (p2p_client) {
            p2p_client.retryConnect();
        }
    });

    document.getElementById('leaveClosed')?.addEventListener('click', (e) => {
        e.preventDefault();
        allow_unload = true;
        if (p2p_client) p2p_client.disconnect();
        localStorage.removeItem('last_room');
        localStorage.removeItem('last_room_ts');
        sessionStorage.removeItem('student_name_cache');
        window.location.href = get_index_url();
    });

    if (els.openMembersBtn) els.openMembersBtn.addEventListener('click', (e) => {
        if (!is_admin || !p2p_host) return;
        e.preventDefault();
        if (els.membersSearchInput) els.membersSearchInput.value = '';
        toggle_overlay('settingsOverlay', false);
        render_members_modal();
        toggle_overlay('membersOverlay', true);
        setTimeout(() => els.membersSearchInput?.focus(), 50);
    });

    if (els.closeMembersOverlay) els.closeMembersOverlay.addEventListener('click', (e) => {
        e.preventDefault();
        toggle_overlay('membersOverlay', false);
        toggle_overlay('settingsOverlay', true);
    });

    if (els.membersOverlay) els.membersOverlay.addEventListener('click', (e) => {
        if (e.target === els.membersOverlay) {
            toggle_overlay('membersOverlay', false);
            toggle_overlay('settingsOverlay', true);
        }
    });

    if (els.membersSearchInput) els.membersSearchInput.addEventListener('input', () => {
        render_members_modal();
    });

    if (els.liveDownloadToggle) {
        els.liveDownloadToggle.addEventListener('change', () => {
            update_live_download_form_ui();
        });
    }

    if (els.pickDepositFolderBtn) {
        els.pickDepositFolderBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            if (!supports_dir_picker) return;
            try {
                pending_live_folder_handle = await window.showDirectoryPicker({ mode: 'readwrite' });
                update_live_download_form_ui();
            } catch (err) {
                if (err && err.name !== 'AbortError') {
                    notif('Impossible d\'ouvrir le sélecteur de dossier.', 'error');
                }
            }
        });
    }

    if (els.downloadAllPendingBtn) {
        els.downloadAllPendingBtn.addEventListener('click', (e) => {
            e.preventDefault();
            download_all_pending_deposits_zip(els.downloadAllPendingBtn);
        });
    }

    if (els.logoutDownloadAllBtn) {
        els.logoutDownloadAllBtn.addEventListener('click', (e) => {
            e.preventDefault();
            download_all_pending_deposits_zip(els.logoutDownloadAllBtn);
        });
    }

    if (els.unsavedDownloadAllBtn) {
        els.unsavedDownloadAllBtn.addEventListener('click', (e) => {
            e.preventDefault();
            download_all_pending_deposits_zip(els.unsavedDownloadAllBtn);
        });
    }

    if (els.closeUnsavedOverlay) {
        els.closeUnsavedOverlay.addEventListener('click', (e) => {
            e.preventDefault();
            toggle_overlay('unsavedFilesOverlay', false);
        });
    }

    window.addEventListener('beforeunload', (e) => {
        if (allow_unload) return;
        const activeHost = is_host_mode && p2p_host && !p2p_host.isClosing;
        const activeClient = p2p_client && p2p_client.hasEverConnected && !p2p_client.isClosedByHost && !p2p_client.isIntentionalClose;
        if (activeHost && p2p_host.getUndownloadedSummary().undownloadedCount > 0) {
            render_unsaved_warning_modal();
            toggle_overlay('unsavedFilesOverlay', true);
        }
        if (activeHost || activeClient) {
            e.preventDefault();
            e.returnValue = '';
        }
    });

    window.addEventListener('i18nLoaded', () => {
        apply_role_form_labels();
        update_logout_host_message();
        update_storage_ui();
        render_announcements();
        render_tickets_from_state(false);
        if (is_admin) setup_csv_settings();
    });

    setup_drag_and_drop();
}

function setup_drag_and_drop() {
    const { dropArea, fileInput } = ui_elements;
    if (!dropArea || !fileInput) return;
    dropArea.onclick = () => { if (pending_files.length >= max_files) return notif("Limite atteinte.", "error"); fileInput.click(); };
    fileInput.onchange = () => { if (fileInput.files.length) { add_files(Array.from(fileInput.files)); fileInput.value = ''; } };

    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(evt => dropArea.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); }, false));
    dropArea.addEventListener('dragenter', () => dropArea.classList.add('drag-over'));
    dropArea.addEventListener('dragleave', () => dropArea.classList.remove('drag-over'));
    dropArea.addEventListener('drop', (e) => { dropArea.classList.remove('drag-over'); add_files(Array.from(e.dataTransfer.files)); });
}

function add_files(files) {
    if (pending_files.length + files.length > max_files) return notif(`Trop de fichiers (max ${max_files}).`, "error");
    pending_files = [...pending_files, ...files];
    render_pending_files();
}

window.addEventListener('DOMContentLoaded', () => {
    init_app();
});
