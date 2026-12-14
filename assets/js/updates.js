'use strict';

(function (global) {
    const RAW_UPDATES_URL = 'https://raw.githubusercontent.com/charly-chrtx/ticket-edu/main/updates.json';
    const LOCAL_UPDATES_URL = './updates.json';
    const API_RELEASES_URL = 'https://api.github.com/repos/charly-chrtx/ticket-edu/releases?per_page=10';
    const CACHE_KEY = 'ticket_updates_cache';
    const CACHE_TTL_MS = 10 * 60 * 1000;
    const VERSION_SEEN_KEY = 'ticket_version_seen';

    const SECTION_META = [
        { key: 'features', i18n: 'landing.changelogs.features', fallback: 'Fonctionnalités' },
        { key: 'ui_ux', i18n: 'landing.changelogs.ui_ux', fallback: 'Interface (UI/UX)' },
        { key: 'misc', i18n: 'landing.changelogs.misc', fallback: 'Divers' }
    ];

    function sanitizeBannerUrl(raw) {
        const url = String(raw || '').trim();
        if (!url) return '';
        if (url.startsWith('./assets/') && !url.includes('..') && !url.includes('\\') && !/[\x00-\x1f\s]/.test(url)) {
            return url;
        }
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'https:') return parsed.href;
        } catch (_) {}
        return '';
    }

    function parseReleaseBody(body) {
        const sections = { features: [], ui_ux: [], misc: [] };
        let banner = '';
        let current = 'misc';
        const lines = String(body || '').split(/\r?\n/);

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;

            const commentBanner = line.match(/^<!--\s*banner:\s*(.+?)\s*-->$/i);
            if (commentBanner) {
                if (!banner) banner = sanitizeBannerUrl(commentBanner[1]);
                continue;
            }

            const mdImg = line.match(/^!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
            if (mdImg && !banner) {
                const candidate = sanitizeBannerUrl(mdImg[1]);
                if (candidate) {
                    banner = candidate;
                    continue;
                }
            }

            const heading = line.match(/^#{1,4}\s+(.+)$/);
            if (heading) {
                const label = heading[1].toLowerCase().trim();
                if (/^(fonctionnalit[eé]s|features)$/.test(label)) current = 'features';
                else if (/^(interface(\s*\(ui\/ux\))?|ui\/ux)$/.test(label)) current = 'ui_ux';
                else current = 'misc';
                continue;
            }

            const bullet = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
            if (bullet) {
                sections[current].push(bullet[1].trim());
            }
        }

        return { banner, sections };
    }

    function formatLatestVersion(releases, explicitLatest) {
        if (explicitLatest && typeof explicitLatest === 'string') {
            return explicitLatest.trim();
        }
        const first = Array.isArray(releases) && releases[0];
        if (!first) return '';
        const label = String(first.version || first.tag || '').trim();
        return label.replace(/\bv(\d)/, 'V$1');
    }

    function parseGitHubReleases(apiList) {
        if (!Array.isArray(apiList)) {
            return { latestVersion: '', releases: [] };
        }
        const releases = [];
        for (const item of apiList) {
            if (!item || item.draft) continue;
            const tag = String(item.tag_name || '').trim();
            if (!tag) continue;
            const parsed = parseReleaseBody(item.body);
            const fallbackTitle = `${item.prerelease ? 'Pre-release' : 'Release'} ${tag}`;
            releases.push({
                version: String(item.name || '').trim() || fallbackTitle,
                tag,
                prerelease: Boolean(item.prerelease),
                historical: false,
                publishedAt: item.published_at || item.created_at || '',
                banner: parsed.banner,
                sections: parsed.sections
            });
        }
        return {
            latestVersion: formatLatestVersion(releases),
            releases
        };
    }

    function normalizeUpdatesPayload(data) {
        if (!data || !Array.isArray(data.releases)) return null;
        return {
            latestVersion: formatLatestVersion(data.releases, data.latestVersion),
            releases: data.releases
        };
    }

    async function fetchJson(url, fetchImpl) {
        const res = await fetchImpl(url, { cache: 'no-cache' });
        if (!res || !res.ok) {
            throw new Error(`HTTP ${res ? res.status : 'unknown'}`);
        }
        return res.json();
    }

    function readCache(storage, now) {
        if (!storage) return null;
        try {
            const raw = storage.getItem(CACHE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed.timestamp !== 'number') return null;
            if ((now - parsed.timestamp) >= CACHE_TTL_MS) return null;
            return normalizeUpdatesPayload(parsed.data);
        } catch (_) {
            return null;
        }
    }

    function writeCache(storage, data, now) {
        if (!storage || !data) return;
        try {
            storage.setItem(CACHE_KEY, JSON.stringify({ timestamp: now, data }));
        } catch (_) {}
    }

    async function fetchUpdates(options = {}) {
        const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(global) : null);
        const storage = options.storage !== undefined ? options.storage : (typeof localStorage !== 'undefined' ? localStorage : null);
        const now = typeof options.now === 'number' ? options.now : Date.now();

        if (!fetchImpl) {
            return { latestVersion: '', releases: [] };
        }

        const primaryUrls = options.primaryUrls || [RAW_UPDATES_URL, LOCAL_UPDATES_URL];
        for (const url of primaryUrls) {
            try {
                const payload = normalizeUpdatesPayload(await fetchJson(url, fetchImpl));
                if (payload) return payload;
            } catch (_) {}
        }

        //avoid classroom github rate limits
        const cached = readCache(storage, now);
        if (cached) return cached;

        try {
            const apiList = await fetchJson(options.apiUrl || API_RELEASES_URL, fetchImpl);
            const parsed = parseGitHubReleases(apiList);
            if (parsed.releases.length > 0) {
                writeCache(storage, parsed, now);
            }
            return parsed;
        } catch (_) {
            return { latestVersion: '', releases: [] };
        }
    }

    function translateText(key, fallback) {
        const lm = global.localeManager;
        if (lm && typeof lm.translate === 'function') {
            const value = lm.translate(key);
            if (value && value !== key) return value;
        }
        return fallback;
    }

    function renderChangelog(releases, container) {
        const target = container || (typeof document !== 'undefined' ? document.getElementById('changelogEntries') : null);
        if (!target || typeof document === 'undefined') return;

        target.textContent = '';
        const list = Array.isArray(releases) ? releases : [];

        list.forEach((entry, entryIdx) => {
            if (!entry || typeof entry !== 'object') return;

            const wrapper = document.createElement('div');
            wrapper.className = 'changelog-entry';
            wrapper.style.marginBottom = '20px';

            const safeBanner = sanitizeBannerUrl(entry.banner);
            if (safeBanner) {
                const img = document.createElement('img');
                img.className = 'banner';
                img.src = safeBanner;
                img.alt = entry.version || entry.tag || 'Release banner';
                img.style.cssText = 'min-width: 100% !important; border-radius: 35px; border: #000 2px solid; box-shadow: 0px 3px 0px 0px #00000020;';
                wrapper.appendChild(img);
            }

            const title = document.createElement('h2');
            title.style.marginBottom = '15px';
            title.style.color = 'var(--text-color)';
            title.textContent = String(entry.version || entry.tag || '');
            wrapper.appendChild(title);

            const sections = entry.sections && typeof entry.sections === 'object' ? entry.sections : {};
            const activeSections = SECTION_META.filter((meta) => Array.isArray(sections[meta.key]) && sections[meta.key].length > 0);

            activeSections.forEach((meta, sectionIdx) => {
                const strong = document.createElement('strong');
                strong.style.cssText = 'color: var(--text-color); display: block; margin-bottom: 5px;';
                strong.setAttribute('data-i18n', meta.i18n);
                strong.textContent = translateText(meta.i18n, meta.fallback);
                wrapper.appendChild(strong);

                const ul = document.createElement('ul');
                const isLastSection = sectionIdx === activeSections.length - 1;
                ul.style.cssText = isLastSection
                    ? 'margin: 0; padding-left: 20px; color: #808080;'
                    : 'margin: 0 0 10px 0; padding-left: 20px; color: #808080;';

                sections[meta.key].forEach((item) => {
                    const li = document.createElement('li');
                    li.textContent = String(item);
                    ul.appendChild(li);
                });

                wrapper.appendChild(ul);
            });

            if (entryIdx < list.length - 1) {
                const hr = document.createElement('hr');
                hr.style.cssText = 'border: 0; border-top: 1px solid #e0e0e0; margin: 30px 0;';
                wrapper.appendChild(hr);
            }

            target.appendChild(wrapper);
        });

        const lm = global.localeManager;
        if (lm) {
            if (typeof lm.translatePage === 'function') lm.translatePage();
            else if (typeof lm.applyTranslations === 'function') lm.applyTranslations();
        }
    }

    function updateVersionDisplay(latestVersion) {
        if (typeof document === 'undefined' || !latestVersion) return;
        document.querySelectorAll('.version-number-display').forEach((el) => {
            el.textContent = latestVersion;
        });
    }

    function createVersionToastNode(latestVersion) {
        const container = document.createElement('span');
        const prefix = translateText('landing.new_version_msg', 'Nouvelle version de Ticket');
        container.appendChild(document.createTextNode(`${prefix} `));

        const versionLink = document.createElement('span');
        versionLink.style.cursor = 'pointer';
        versionLink.style.textDecoration = 'underline wavy #9ecaff';
        versionLink.style.fontWeight = 'bold';
        versionLink.textContent = latestVersion;
        versionLink.addEventListener('click', () => {
            const overlay = document.getElementById('changelogOverlay');
            if (overlay) overlay.style.display = 'flex';
        });

        container.appendChild(versionLink);
        container.appendChild(document.createTextNode(' !'));
        return container;
    }

    function isI18nReady() {
        const lm = global.localeManager;
        return Boolean(lm && (lm.isLoaded || (lm.translations && Object.keys(lm.translations).length > 0)));
    }

    function waitForI18n() {
        if (isI18nReady()) return Promise.resolve();
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                resolve();
            };
            global.addEventListener('i18nLoaded', finish, { once: true });
            //prevent i18n hang blocking version
            setTimeout(finish, 4000);
        });
    }

    function handleUrlErrors() {
        if (typeof window === 'undefined' || typeof URLSearchParams === 'undefined') return;
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.get('error') === 'notfound') {
            const msg = translateText('notifications.room_not_found', 'Salle introuvable.');
            if (typeof global.notif === 'function') {
                global.notif(msg, 'error');
            }
            const newUrl = `${window.location.protocol}//${window.location.host}${window.location.pathname}`;
            window.history.replaceState({ path: newUrl }, '', newUrl);
        }
    }

    async function init() {
        const storedVersion = typeof localStorage !== 'undefined' ? localStorage.getItem(VERSION_SEEN_KEY) : null;
        const [updates] = await Promise.all([fetchUpdates(), waitForI18n()]);

        handleUrlErrors();
        renderChangelog(updates.releases);

        if (updates.latestVersion) {
            updateVersionDisplay(updates.latestVersion);

            if (storedVersion !== updates.latestVersion) {
                setTimeout(() => {
                    if (typeof global.notif === 'function') {
                        global.notif(createVersionToastNode(updates.latestVersion), 'info');
                    }
                    if (typeof localStorage !== 'undefined') {
                        localStorage.setItem(VERSION_SEEN_KEY, updates.latestVersion);
                    }
                }, 1000);
            }
        }
    }

    const TicketUpdates = {
        RAW_UPDATES_URL,
        LOCAL_UPDATES_URL,
        API_RELEASES_URL,
        CACHE_KEY,
        CACHE_TTL_MS,
        sanitizeBannerUrl,
        parseReleaseBody,
        parseGitHubReleases,
        fetchUpdates,
        renderChangelog,
        updateVersionDisplay,
        createVersionToastNode,
        isI18nReady,
        init
    };

    global.TicketUpdates = TicketUpdates;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = TicketUpdates;
    }

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                init();
            });
        } else {
            init();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
