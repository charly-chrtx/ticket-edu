'use strict';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 3 * 60 * 60 * 1000;

const isMobile = Boolean(window.isMobile) || screen.width <= 768 || /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
const targetRoomFile = isMobile ? "room-phone.html" : "room.html";

let userId = localStorage.getItem('userId');
if (!userId) {
  userId = crypto.randomUUID();
  localStorage.setItem('userId', userId);
}

function generateRoomCode(length = 5) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function tryAutoJoin() {
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.has('error')) {
    localStorage.removeItem('last_room');
    localStorage.removeItem('last_room_ts');
    return;
  }

  const lastRoom = localStorage.getItem('last_room');
  const lastRoomTs = parseInt(localStorage.getItem('last_room_ts') || '0', 10);

  if (!lastRoom) return;

  const isHost = localStorage.getItem('ticket_host_' + lastRoom.toUpperCase()) === userId;
  const isFresh = lastRoomTs > 0 && (Date.now() - lastRoomTs) < ROOM_TTL_MS;

  if (isHost && isFresh) {
    window.location.href = `${targetRoomFile}?room=${lastRoom.toUpperCase()}`;
  } else {
    localStorage.removeItem('last_room');
    localStorage.removeItem('last_room_ts');
  }
}

tryAutoJoin();

const actionButtons = document.querySelectorAll('.action-buttons .button-text');
const buttons = actionButtons.length >= 2 ? actionButtons : document.querySelectorAll('.button-text');
const joinBtn = buttons[0] || null;
const createBtn = buttons[1] || null;

const joinOverlay = document.getElementById('joinOverlay');
const joinCodeInput = document.getElementById('joinCodeInput');
const confirmJoinBtn = document.getElementById('confirmJoin');
const cancelJoinBtn = document.getElementById('cancelJoin');

if (joinBtn && joinOverlay && joinCodeInput) {
  joinBtn.addEventListener('click', (e) => {
    e.preventDefault();
    joinOverlay.style.display = 'flex';
    joinCodeInput.value = '';
    setTimeout(() => joinCodeInput.focus(), 50);
  });
}

function closeOverlay() {
  if (joinOverlay) joinOverlay.style.display = 'none';
}

if (cancelJoinBtn) {
  cancelJoinBtn.addEventListener('click', (e) => {
    e.preventDefault();
    closeOverlay();
  });
}

if (joinOverlay) {
  joinOverlay.addEventListener('click', (e) => {
    if (e.target === joinOverlay) {
      closeOverlay();
    }
  });
}

function submitJoin() {
  if (!joinCodeInput) return;
  const code = (joinCodeInput.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code) {
    localStorage.setItem('last_room', code);
    localStorage.setItem('last_room_ts', String(Date.now()));
    window.location.href = `${targetRoomFile}?room=${code}`;
  }
}

if (confirmJoinBtn) {
  confirmJoinBtn.addEventListener('click', (e) => {
    e.preventDefault();
    submitJoin();
  });
}

if (joinCodeInput) {
  joinCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitJoin();
    }
  });
}

if (createBtn) {
  createBtn.addEventListener('click', (e) => {
    e.preventDefault();
    const code = generateRoomCode(5);
    localStorage.setItem('ticket_host_' + code, userId);
    localStorage.setItem('last_room', code);
    localStorage.setItem('last_room_ts', String(Date.now()));
    window.location.href = `${targetRoomFile}?room=${code}`;
  });
}
