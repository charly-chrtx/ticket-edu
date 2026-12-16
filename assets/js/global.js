const ICON_PATHS = {
  'light': './assets/icon/png/lightmod.png',
  'auto': './assets/icon/png/automod.png',
  'dark': './assets/icon/png/darkmod.png'
};

const themeRadios = document.querySelectorAll('input[name="ThemeOption"]');
const indexThemeBtn = document.getElementById('indexThemeToggle');
const themeIcon = document.getElementById('themeIcon');
const savedTheme = localStorage.getItem('theme_preference') || 'auto';

function applyTheme(theme) {

  localStorage.setItem('theme_preference', theme);

  if (themeRadios.length > 0) {
      const radioToSelect = document.querySelector(`input[name="ThemeOption"][value="${theme}"]`);
      if (radioToSelect) radioToSelect.checked = true;
  }

  if (themeIcon && ICON_PATHS[theme]) {
    themeIcon.src = ICON_PATHS[theme];
    themeIcon.alt = "Mode actuel : " + theme;
  }

  if (theme === 'dark') {
    document.body.classList.add('dark-mode');
  } else if (theme === 'light') {
    document.body.classList.remove('dark-mode');
  } else if (theme === 'auto') {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
    }
  }
}

function cycleNextTheme() {
  const currentTheme = localStorage.getItem('theme_preference') || 'auto';
  let nextTheme;

  if (currentTheme === 'light') {
    nextTheme = 'auto';
  } else if (currentTheme === 'auto') {
    nextTheme = 'dark';
  } else {
    nextTheme = 'light';
  }

  applyTheme(nextTheme);
}

applyTheme(savedTheme);

themeRadios.forEach(radio => {
  radio.addEventListener('change', (e) => {
    applyTheme(e.target.value);
  });
});

if (indexThemeBtn) {
  indexThemeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    cycleNextTheme();
  });
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  const currentTheme = localStorage.getItem('theme_preference');
  if (currentTheme === 'auto') {
    applyTheme('auto');
  }
});

function canAutoplayAudio() {
    return !navigator.userActivation || navigator.userActivation.hasBeenActive;
}

function notif(message, type = 'info', isHtml = false) {
    const styles = {
        success: { 
            icon: './assets/icon/png/success.png',
            sound: './assets/sound/success.mp3',
            color: '#9ecaff'
        },
        error: { 
            icon: './assets/icon/png/error.png',
            sound: './assets/sound/error.mp3',
            color: '#9ecaff'
        },
        info: { 
            icon: './assets/icon/png/info.png',
            sound: './assets/sound/success.mp3',
            color: '#9ecaff'
        }
    };

    const selectedStyle = styles[type] || styles['info'];

    if (selectedStyle.sound && canAutoplayAudio()) {
        const rawVolume = localStorage.getItem('savedVolume');
        const parsedVolume = rawVolume !== null ? parseInt(rawVolume, 10) : 50;
        const safeVolume = Number.isFinite(parsedVolume) ? Math.min(100, Math.max(0, parsedVolume)) : 50;
        if (safeVolume > 0) {
            const audio = new Audio(selectedStyle.sound);
            audio.volume = safeVolume / 100;
            audio.play().catch(error => {
                if (!error || error.name !== 'NotAllowedError') {
                    console.warn("Impossible de jouer le son de notification :", error);
                }
            });
        }
    }

    let container = document.getElementById('notif-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'notif-container';
        container.className = 'notif-container';
        document.body.appendChild(container);
    }

    const notifEl = document.createElement('div');
    notifEl.className = 'custom-notif';

    const progressEl = document.createElement('div');
    progressEl.className = 'notif-progress';
    progressEl.style.backgroundColor = selectedStyle.color || '#ccc';

    const iconEl = document.createElement('img');
    iconEl.src = selectedStyle.icon;
    iconEl.className = 'notif-icon';
    iconEl.onerror = () => {
        iconEl.src = './assets/icon/png/icon thin.png';
    };

    const msgSpan = document.createElement('span');
    msgSpan.className = 'notif-message';
    if (typeof Node !== 'undefined' && message instanceof Node) {
        msgSpan.appendChild(message);
    } else if (isHtml === true) {
        msgSpan.innerHTML = String(message ?? '');
    } else {
        msgSpan.textContent = String(message ?? '');
    }

    const closeBtn = document.createElement('img');
    closeBtn.src = './assets/icon/png/cross.png';
    closeBtn.className = 'notif-icon close-btn';

    notifEl.appendChild(progressEl);
    notifEl.appendChild(iconEl);
    notifEl.appendChild(msgSpan);
    notifEl.appendChild(closeBtn);

    let progressTimer = null;
    let fadeTimer = null;
    let removeTimer = null;

    closeBtn.onclick = () => {
        clearTimeout(progressTimer);
        clearTimeout(fadeTimer);
        clearTimeout(removeTimer);
        notifEl.remove();
    };
    container.appendChild(notifEl);

    progressTimer = setTimeout(() => {
        progressEl.style.transition = "width 5s linear";
        progressEl.style.width = "0%";
    }, 50);

    fadeTimer = setTimeout(() => {
        notifEl.style.opacity = '0';
        removeTimer = setTimeout(() => notifEl.remove(), 300);
    }, 5000);
}

const rangeInput = document.getElementById('rangeInput');
const sliderFill = document.getElementById('sliderFill');
const volumebutton = document.getElementById('volumebutton'); 
const volumeIcon = document.querySelector('.slider-icon');
const tickSound = new Audio('./assets/sound/volume.mp3');
const startingMusic = document.getElementById("startinMusic");
const muteButton = document.getElementById('indexSoundToggle');

const icons = {
    mute: './assets/icon/png/volume_off.png',
    low: './assets/icon/png/volume_low.png',
    mid: './assets/icon/png/volume_mid.png',
    high: './assets/icon/png/volume_high.png'
};

const savedVolume = localStorage.getItem('savedVolume');
const parsedSavedVolume = savedVolume !== null ? parseInt(savedVolume, 10) : 50;
const initialVolume = Number.isFinite(parsedSavedVolume) ? Math.min(100, Math.max(0, parsedSavedVolume)) : 50;

if (rangeInput) {
    rangeInput.value = initialVolume;
}

let previousValue = initialVolume;
let lastStep = Math.floor(previousValue / 15);

function updateSlider() {
    if (!rangeInput) return;

    const parsedVal = parseInt(rangeInput.value, 10);
    const val = Number.isFinite(parsedVal) ? Math.min(100, Math.max(0, parsedVal)) : 50;
    if (String(val) !== String(rangeInput.value)) {
        rangeInput.value = val;
    }

    const currentStep = Math.floor(val / 15);
    const volumeLevel = val / 100;
    
    if (tickSound) tickSound.volume = volumeLevel;
    if (startingMusic) startingMusic.volume = volumeLevel;

    if (currentStep !== lastStep) {
        if (tickSound) {
            tickSound.currentTime = 0;
            tickSound.play().catch(() => {});
        }
        lastStep = currentStep;
    }
    
    if (sliderFill) sliderFill.style.width = val + '%';

    let iconSrc;
    if (val === 0) {
        iconSrc = icons.mute;
    } else if (val > 0 && val <= 33) {
        iconSrc = icons.low;
    } else if (val > 33 && val <= 66) {
        iconSrc = icons.mid;
    } else {
        iconSrc = icons.high;
    }

    if (volumeIcon) volumeIcon.src = iconSrc;
    if (volumebutton) volumebutton.src = iconSrc;

    localStorage.setItem('savedVolume', val);
}

function toggleMute() {
    if (!rangeInput) return;

    const currentVal = parseInt(rangeInput.value, 10);
    if (Number.isFinite(currentVal) && currentVal > 0) {
        previousValue = currentVal;
        rangeInput.value = 0;
    } else {
        const prev = parseInt(previousValue, 10);
        rangeInput.value = (Number.isFinite(prev) && prev > 0) ? Math.min(100, prev) : 50;
    }
    updateSlider();
}

if (volumeIcon) {
    volumeIcon.addEventListener('click', toggleMute);
}

if (muteButton) {
    muteButton.addEventListener('click', (e) => {
        e.preventDefault();
        toggleMute();
    });
}

window.addEventListener('load', function() {
    if (startingMusic) {
        updateSlider();
        if (initialVolume > 0 && canAutoplayAudio()) {
            startingMusic.play().catch(error => {
                if (!error || error.name !== 'NotAllowedError') {
                    console.warn("Erreur lecture audio :", error);
                }
            });
        }
    }
});

if (rangeInput) {
    rangeInput.addEventListener('input', updateSlider);
    updateSlider();
}

const closeLangOverlay = document.getElementById('closeLangOverlay');
const languageOverlay = document.getElementById('languageOverlay');
const settingsOverlayRef = document.getElementById('settingsOverlay');

if (closeLangOverlay && languageOverlay) {
    closeLangOverlay.addEventListener('click', (e) => {
        e.preventDefault();
        languageOverlay.style.display = 'none';
        if (settingsOverlayRef) settingsOverlayRef.style.display = 'flex';
    });
}

if (languageOverlay) {
    languageOverlay.addEventListener('click', (e) => {
        if (e.target === languageOverlay) {
            languageOverlay.style.display = 'none';
            if (settingsOverlayRef) settingsOverlayRef.style.display = 'flex';
        }
    });
}