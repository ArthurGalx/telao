// Telão — parte do navegador.
// Quem transmite manda o vídeo direto pra cada amigo que está assistindo (WebRTC).
// Cada pessoa pode mandar a tela e a câmera. A câmera vai num quadrado separado
// ou recortada (sem o fundo) por cima da tela de alguém. Qualquer um pode arrastar
// e redimensionar as pessoas recortadas, e todo mundo vê a mesma posição.

const $ = (s) => document.querySelector(s);

const PRESETS = {
  leve: { w: 854, h: 480, fps: 30, bitrate: 1_200_000, label: '480p · 30 fps', desc: 'PC ou internet mais fracos' },
  normal: { w: 1280, h: 720, fps: 30, bitrate: 2_500_000, label: '720p · 30 fps', desc: 'Bom pra quase tudo' },
  fluida: { w: 1280, h: 720, fps: 60, bitrate: 4_000_000, label: '720p · 60 fps', desc: 'Jogos rápidos' },
  alta: { w: 1920, h: 1080, fps: 30, bitrate: 5_000_000, label: '1080p · 30 fps', desc: 'Vídeos e filmes bem nítidos' },
  maxima: { w: 1920, h: 1080, fps: 60, bitrate: 8_000_000, label: '1080p · 60 fps', desc: 'Precisa de PC e internet bons' },
};
let quality = PRESETS[localStorage.getItem('telao-qualidade')] ? localStorage.getItem('telao-qualidade') : 'normal';
const CAM_BITRATE = 600_000;
const FACE_BITRATE = 900_000;

// Recortar o fundo da própria câmera precisa de recursos do Chrome e do Edge.
// (Quem só assiste vê as pessoas recortadas em qualquer navegador.)
const CAN_CUTOUT =
  'MediaStreamTrackProcessor' in window && 'MediaStreamTrackGenerator' in window && 'OffscreenCanvas' in window;

const cleanRoom = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
const randomRoom = () => 'sala-' + Math.random().toString(36).slice(2, 7);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const params = new URLSearchParams(location.search);
const room = cleanRoom(params.get('sala'));

let ws = null;
let myId = null;
let myName = '';
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let msgChain = Promise.resolve();

// O que eu capturo e o que eu mando
let screenStream = null; // o que o Chrome capturou (tela, janela ou guia)
let camStream = null; // minha câmera
let facePack = null; // minha câmera recortada (imagem + máscara lado a lado)
let camChoice = 'separate'; // 'separate' ou 'on:<id de quem tem a tela>'
let myFace = null; // { target, x, y, h } da minha câmera recortada
let out = { screen: null, cam: null, face: null }; // o que está sendo enviado
let outKey = '';
let stateSent = '';
let refreshChain = Promise.resolve();

const peers = new Map(); // id -> { id, name, live, screen, face }
const watchers = new Set(); // amigos que pediram pra assistir o que eu mando
const sending = new Map(); // id do amigo -> RTCPeerConnection
const receiving = new Map(); // id de quem transmite -> { pc, tiles: Map(tipo -> janela) }
const closedByMe = new Set(); // transmissões que eu fechei (não reabrir sozinho)
const localTiles = new Map(); // tipo -> janela com a prévia do que eu mando
const faceStreams = new Map(); // id -> vídeo da câmera recortada daquela pessoa
const faceOverlays = new Map(); // id -> pessoa recortada desenhada em cima de uma tela
let camBusy = false; // carregando o recorte do fundo

// ---------- Ícones ----------

const ICONS = {
  screen: '<rect x="3" y="4" width="18" height="12.5" rx="2.2"/><path d="M8.5 20h7M12 16.5V20M12 13V7.5M9.5 10 12 7.5l2.5 2.5"/>',
  cam: '<rect x="2.8" y="6" width="13" height="12" rx="2.6"/><path d="m15.8 10.4 5.4-3.1v9.4l-5.4-3.1"/>',
  'cam-off': '<path d="M9.5 6h3.7a2.6 2.6 0 0 1 2.6 2.6v3.2m0 0 5.4-3.1v7.3M15.8 15.4a2.6 2.6 0 0 1-2.6 2.6H5.4a2.6 2.6 0 0 1-2.6-2.6V8.6A2.6 2.6 0 0 1 5 6.1M3 3l18 18"/>',
  chevron: '<path d="m6.5 14.5 5.5-5.5 5.5 5.5"/>',
  layout: '<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="M14.5 4.5v15M14.5 9.5H21M14.5 14.5H21"/>',
  leave: '<path d="M14 4.5h3.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H14M9.5 8 5.5 12l4 4M5.5 12H15"/>',
  people: '<circle cx="9" cy="8.5" r="3.4"/><path d="M2.8 19.5a6.2 6.2 0 0 1 12.4 0M15.5 5.2a3.4 3.4 0 0 1 0 6.6M17.6 14a6.2 6.2 0 0 1 3.6 5.5"/>',
  copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.2"/><path d="M15.5 8.5V6.2A2.2 2.2 0 0 0 13.3 4H6.2A2.2 2.2 0 0 0 4 6.2v7.1a2.2 2.2 0 0 0 2.2 2.2h2.3"/>',
  link: '<path d="M10.2 13.8a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-.9.9M13.8 10.2a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l.9-.9"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  pin: '<path d="M9 3.8h6M10 3.8l-.6 5.6-3 3.1v1.3h11.2v-1.3l-3-3.1-.6-5.6M12 13.8V20"/>',
  pip: '<rect x="3" y="5" width="18" height="14" rx="2.2"/><rect x="12" y="11.5" width="6.5" height="5" rx="1.2"/>',
  fullscreen: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  cutout: '<circle cx="12" cy="8.2" r="3.3"/><path d="M5.5 20.5a6.5 6.5 0 0 1 13 0M3 7V4.5A1.5 1.5 0 0 1 4.5 3H7M17 3h2.5A1.5 1.5 0 0 1 21 4.5V7"/>',
  square: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="12" cy="10.5" r="2.6"/><path d="M7.5 20a4.5 4.5 0 0 1 9 0"/>',
  volume: '<path d="M4 9.5v5h3.6L12.5 18V6L7.6 9.5H4z"/><path d="M16 9a4.2 4.2 0 0 1 0 6M18.6 6.4a7.8 7.8 0 0 1 0 11.2"/>',
};

function setIcon(el, name) {
  el.querySelector(':scope > svg.i')?.remove();
  el.insertAdjacentHTML('afterbegin', `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`);
  el.dataset.icon = name;
}
function injectIcons(root) {
  for (const el of root.querySelectorAll('[data-icon]')) setIcon(el, el.dataset.icon);
}

// ---------- Telas ----------

function showHome() {
  $('#home').hidden = false;
  const input = $('#room-input');
  input.value = randomRoom();
  input.select();
  const go = () => {
    const r = cleanRoom(input.value) || randomRoom();
    location.search = '?sala=' + r;
  };
  $('#create-btn').onclick = go;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go();
  });
}

function showJoin() {
  $('#join').hidden = false;
  $('#join-room').textContent = room;
  const input = $('#name-input');
  input.value = localStorage.getItem('telao-nome') || '';
  input.focus();
  const go = () => {
    myName = input.value.trim().slice(0, 24);
    if (!myName) return input.focus();
    localStorage.setItem('telao-nome', myName);
    $('#join').hidden = true;
    enterRoom();
  };
  $('#join-btn').onclick = go;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go();
  });
}

function enterRoom() {
  $('#app').hidden = false;
  $('#room-label').textContent = room;
  document.title = `Telão · ${room}`;

  $('#copy-btn').onclick = copyLink;
  $('#invite-btn').onclick = copyLink;
  $('#leave-btn').onclick = () => (location.href = '/');

  const streamBtn = $('#stream-btn');
  const canShare = !!navigator.mediaDevices?.getDisplayMedia;
  if (!canShare) {
    streamBtn.disabled = true;
    streamBtn.title = 'Compartilhar a tela só funciona no computador';
    $('[data-menu="share-menu"]').disabled = true;
    $('[data-action="share"]').hidden = true;
  }
  streamBtn.onclick = () => (screenStream ? stopScreen() : startScreen());
  $('[data-action="share"]').onclick = () => !screenStream && startScreen();

  const camBtn = $('#cam-btn');
  if (!navigator.mediaDevices?.getUserMedia) {
    camBtn.closest('.split').hidden = true;
    $('[data-action="cam"]').hidden = true;
  }
  camBtn.onclick = () => (camStream ? stopCam() : startCam());
  $('[data-action="cam"]').onclick = () => !camStream && startCam();

  const peopleBtn = $('#people-btn');
  const panel = $('#people-panel');
  const togglePanel = (open) => {
    panel.hidden = !open;
    peopleBtn.classList.toggle('active', open);
  };
  peopleBtn.onclick = () => togglePanel(panel.hidden);
  $('#people-close').onclick = () => togglePanel(false);

  setupMenus();
  setupLayoutControls();
  renderQualityOptions();
  updateButtons();
  renderPeople();
  connect();
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Link da sala copiado. É só mandar no Discord.');
  } catch {
    prompt('Copie o link:', location.href);
  }
}

let toastTimer = null;
function toast(text, { bad = false, ms = 2600 } = {}) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  if (!text) {
    el.hidden = true;
    return;
  }
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.hidden = false;
  if (ms) toastTimer = setTimeout(() => (el.hidden = true), ms);
}

// Aviso que fica até mudar (conexão).
function setStatus(text, bad = false) {
  toast(text, { bad, ms: 0 });
}

// Botões da barra conforme o que está ligado.
function updateButtons() {
  const cam = $('#cam-btn');
  cam.classList.toggle('on', !!camStream);
  cam.classList.toggle('busy', camBusy);
  cam.disabled = camBusy;
  setIcon(cam, camStream ? 'cam' : 'cam-off');
  cam.title = camBusy ? 'Preparando o recorte…' : camStream ? 'Desligar câmera' : 'Ligar câmera';
  const s = $('#stream-btn');
  s.classList.toggle('on', !!screenStream);
  if (!s.disabled) s.title = screenStream ? 'Parar de compartilhar' : 'Compartilhar tela';
}

// ---------- Menus da barra ----------

let openMenu = null;

function setupMenus() {
  for (const b of document.querySelectorAll('[data-menu]')) {
    b.onclick = (e) => {
      e.stopPropagation();
      toggleMenu(b.dataset.menu, b);
    };
  }
  document.addEventListener('pointerdown', (e) => {
    if (openMenu && !e.target.closest('.menu, [data-menu]')) closeMenu();
  });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());
  window.addEventListener('resize', closeMenu);
}

function toggleMenu(id, btn) {
  const same = openMenu?.id === id;
  closeMenu();
  if (same) return;
  const menu = $('#' + id);
  menu.hidden = false;
  btn.classList.add('active');
  const r = (btn.closest('.split') || btn).getBoundingClientRect();
  const w = menu.offsetWidth;
  menu.style.left = clamp(r.left + r.width / 2 - w / 2, 12, innerWidth - w - 12) + 'px';
  openMenu = { id, menu, btn };
}

function closeMenu() {
  if (!openMenu) return;
  openMenu.menu.hidden = true;
  openMenu.btn.classList.remove('active');
  openMenu = null;
}

// Uma linha de opção com bolinha (tipo rádio).
function optionRow(title, sub, on, onPick) {
  const b = document.createElement('button');
  b.className = 'opt' + (on ? ' on' : '');
  b.innerHTML = '<span class="dot"></span><span class="txt"><span></span><small></small></span>';
  b.querySelector('.txt span').textContent = title;
  b.querySelector('small').textContent = sub;
  b.onclick = onPick;
  return b;
}

function renderQualityOptions() {
  const box = $('#quality-options');
  box.textContent = '';
  for (const [key, q] of Object.entries(PRESETS)) {
    box.append(
      optionRow(q.label, q.desc, key === quality, () => {
        setQuality(key);
        closeMenu();
      }),
    );
  }
}

// Troca a qualidade, inclusive no meio da transmissão.
async function setQuality(key) {
  quality = key;
  localStorage.setItem('telao-qualidade', key);
  renderQualityOptions();
  if (!screenStream) return;
  const q = PRESETS[key];
  try {
    await screenStream.getVideoTracks()[0].applyConstraints({
      width: { max: q.w },
      height: { max: q.h },
      frameRate: { ideal: q.fps, max: q.fps },
    });
  } catch (err) {
    console.warn('qualidade', err);
  }
  screenStream.preset = q;
  for (const pc of sending.values()) await applyBitrate(pc);
  toast(`Qualidade: ${q.label}`);
}

// ---------- Conexão com o servidor ----------

async function connect() {
  setStatus('Conectando…');
  try {
    const cfg = await fetch('/config').then((r) => r.json());
    if (cfg.iceServers?.length) iceServers = cfg.iceServers;
  } catch {}

  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => send({ type: 'join', room, name: myName });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    // Processa uma mensagem por vez, na ordem em que chegaram.
    msgChain = msgChain.then(() => handle(msg)).catch((err) => console.error(err));
  };
  ws.onclose = () => {
    setStatus('Sem conexão. Tentando de novo…', true);
    resetConnections();
    setTimeout(connect, 2000);
  };
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
const signal = (to, data) => send({ type: 'signal', to, data });

function resetConnections() {
  for (const pc of sending.values()) pc.close();
  sending.clear();
  watchers.clear();
  for (const id of [...receiving.keys()]) stopWatching(id);
  peers.clear();
  stateSent = '';
  renderPeople();
  updateViewerCount();
}

const isLive = () => !!(out.screen || out.cam || out.face);

// Conta pra sala o que eu estou mandando e onde está minha câmera recortada.
function sendState() {
  const state = { live: isLive(), screen: !!screenStream, face: myFace, cut: CAN_CUTOUT };
  const key = JSON.stringify(state);
  if (key === stateSent) return;
  stateSent = key;
  send({ type: 'state', ...state });
}

async function handle(msg) {
  switch (msg.type) {
    case 'welcome': {
      const oldId = myId;
      myId = msg.id;
      setStatus('');
      peers.clear();
      for (const p of msg.peers) peers.set(p.id, p);
      // Se reconectei, meu id mudou: atualiza onde minha câmera aparece.
      if (oldId && camChoice === 'on:' + oldId) camChoice = 'on:' + myId;
      if (myFace && myFace.target === oldId) myFace.target = myId;
      if (oldId && faceStreams.has(oldId)) {
        faceStreams.set(myId, faceStreams.get(oldId));
        faceStreams.delete(oldId);
      }
      sendState();
      for (const p of msg.peers) if (p.live && !closedByMe.has(p.id)) watch(p.id);
      renderCamOptions();
      renderPeople();
      renderFaces();
      break;
    }

    case 'peer-joined':
      peers.set(msg.peer.id, msg.peer);
      renderPeople();
      break;

    case 'peer-updated': {
      const p = msg.peer;
      if (p.id === myId) {
        // Alguém moveu minha câmera recortada.
        if (myFace && p.face && p.face.target === myFace.target) {
          Object.assign(myFace, { x: p.face.x, y: p.face.y, h: p.face.h });
          stateSent = JSON.stringify({ live: isLive(), screen: !!screenStream, face: myFace, cut: CAN_CUTOUT });
          renderFaces();
        }
        break;
      }
      const prev = peers.get(p.id);
      peers.set(p.id, p);
      if (p.live && !receiving.has(p.id) && !closedByMe.has(p.id)) watch(p.id);
      if (!p.live) {
        closedByMe.delete(p.id);
        stopWatching(p.id);
      }
      if (prev?.screen !== p.screen || prev?.name !== p.name) renderCamOptions();
      renderFaces();
      renderPeople();
      break;
    }

    case 'peer-left':
      peers.delete(msg.id);
      closedByMe.delete(msg.id);
      watchers.delete(msg.id);
      sending.get(msg.id)?.close();
      sending.delete(msg.id);
      stopWatching(msg.id);
      renderCamOptions();
      renderPeople();
      updateViewerCount();
      break;

    case 'signal':
      await handleSignal(msg.from, msg.data);
      break;

    case 'error':
      setStatus(msg.message, true);
      break;
  }
}

async function handleSignal(from, d) {
  if (!d || typeof d !== 'object') return;
  switch (d.t) {
    // --- Chegou em quem transmite ---
    case 'watch':
      watchers.add(from);
      if (isLive()) await startSending(from);
      break;
    case 'unwatch':
      watchers.delete(from);
      sending.get(from)?.close();
      sending.delete(from);
      updateViewerCount();
      break;
    case 'answer': {
      const pc = sending.get(from);
      if (!pc) return;
      await pc.setRemoteDescription(d.sdp);
      await applyBitrate(pc);
      break;
    }

    // --- Alguém mudou onde minha câmera aparece ---
    case 'cam-mode':
      if (typeof d.choice === 'string') applyCamChoice(d.choice, peers.get(from)?.name);
      break;

    // --- Chegou em quem assiste ---
    case 'offer':
      await receiveOffer(from, d.sdp, d.streams);
      break;

    // --- Os dois lados ---
    case 'ice': {
      const pc = d.dir === 's' ? receiving.get(from)?.pc : sending.get(from);
      if (pc && d.c) {
        try {
          await pc.addIceCandidate(d.c);
        } catch (err) {
          console.warn('ICE', err);
        }
      }
      break;
    }
  }
}

// ---------- Tela e câmera ----------

async function startScreen() {
  const q = PRESETS[quality] || PRESETS.normal;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { max: q.w },
        height: { max: q.h },
        frameRate: { ideal: q.fps, max: q.fps },
      },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Som do PC inteiro traria junto as vozes do Discord (eco).
      // Guia: som da guia. Janela: som só daquele programa (o jogo).
      systemAudio: 'exclude',
      windowAudio: 'window',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    if (err.name !== 'NotAllowedError') toast('Não deu pra começar a transmissão: ' + err.message, { bad: true, ms: 6000 });
    return;
  }

  const video = stream.getVideoTracks()[0];
  const surface = video.getSettings().displaySurface;
  const isTab = surface === 'browser';
  // Fica só o som da guia ou do programa ("Application Audio"). Se o Chrome mandou
  // o som do PC inteiro ("System Audio"), descarta: levaria o Discord junto.
  const audio = stream.getAudioTracks()[0];
  const keepAudio = !!audio && (isTab || audio.label === 'Application Audio');
  if (audio && !keepAudio) {
    for (const t of stream.getAudioTracks()) {
      t.stop();
      stream.removeTrack(t);
    }
  }
  stream.soundInfo = keepAudio
    ? ' · com som'
    : audio
      ? ' · sem som (o Chrome só ofereceu o som do PC inteiro, que levaria o Discord)'
      : surface === 'monitor'
        ? ' · sem som (pra ter som, compartilhe a janela do jogo)'
        : ' · sem som';
  // Guia (site, YouTube): manter nitidez. Tela/janela (jogo): equilibrar nitidez e fluidez.
  video.contentHint = isTab ? 'detail' : 'motion';
  video.onended = () => stopScreen(); // clicou em "Parar de compartilhar" no Chrome

  stream.preset = q;
  stream.isTab = isTab;
  screenStream = stream;
  updateButtons();
  if (audio && !keepAudio) toast('Indo sem som: o Chrome só ofereceu o som do PC inteiro, que levaria o Discord junto.', { ms: 6000 });
  renderCamOptions();
  await refreshOutputs();
}

function stopScreen() {
  if (!screenStream) return;
  for (const t of screenStream.getTracks()) t.stop();
  screenStream = null;
  updateButtons();
  renderCamOptions();
  refreshOutputs();
}

async function startCam() {
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
  } catch (err) {
    camStream = null;
    if (err.name === 'NotAllowedError') toast('O navegador não deixou usar a câmera. Libere no cadeado ao lado do endereço do site.', { bad: true, ms: 6000 });
    else toast('Não deu pra ligar a câmera: ' + err.message, { bad: true, ms: 6000 });
    return;
  }
  const t = camStream.getVideoTracks()[0];
  t.contentHint = 'motion';
  t.onended = () => stopCam();
  updateButtons();
  renderCamOptions(true);
  await refreshOutputs();
}

function stopCam() {
  if (!camStream) return;
  for (const t of camStream.getTracks()) t.stop();
  camStream = null;
  updateButtons();
  refreshOutputs();
}

// Opções de onde mostrar minha câmera: quadrado separado ou recortada na tela de alguém.
function renderCamOptions(pickDefault = false) {
  const options = [['separate', 'Quadrado separado', 'Sua câmera numa janela só dela']];
  if (CAN_CUTOUT && myId) {
    if (screenStream) options.push(['on:' + myId, 'Recortada na minha tela', 'Sem o fundo, em cima do que você transmite']);
    for (const p of peers.values()) {
      if (p.screen) options.push(['on:' + p.id, `Recortada na tela de ${p.name}`, 'Sem o fundo, em cima dessa tela']);
    }
  }

  const values = options.map((o) => o[0]);
  let choice = camChoice;
  if (!values.includes(choice) || (pickDefault && choice === 'separate')) {
    choice = 'separate';
    if (localStorage.getItem('telao-cam-modo') !== 'separate') {
      choice = values.includes('on:' + myId) ? 'on:' + myId : values.find((v) => v.startsWith('on:')) || 'separate';
    }
  }

  const box = $('#cam-options');
  box.textContent = '';
  for (const [value, title, sub] of options) {
    box.append(
      optionRow(title, sub, value === choice, () => {
        camChoice = value;
        localStorage.setItem('telao-cam-modo', value === 'separate' ? 'separate' : 'overlay');
        renderCamOptions();
        refreshOutputs();
        closeMenu();
      }),
    );
  }
  if (options.length === 1) {
    const note = document.createElement('p');
    note.className = 'menu-note';
    note.textContent = CAN_CUTOUT
      ? 'Quando alguém compartilhar a tela, dá pra aparecer recortado em cima dela.'
      : 'Recortar o fundo só funciona no Chrome ou no Edge.';
    box.append(note);
  }

  if (choice !== camChoice) {
    camChoice = choice;
    refreshOutputs();
  }
}

// Decide o que mandar (tela, câmera, câmera recortada) e reconecta quem está
// assistindo quando isso muda.
function refreshOutputs() {
  refreshChain = refreshChain.then(doRefresh).catch((err) => console.error(err));
  return refreshChain;
}

async function doRefresh() {
  const target = camStream && CAN_CUTOUT && camChoice.startsWith('on:') ? camChoice.slice(3) : null;

  if (facePack && (!target || facePack.cam !== camStream)) {
    facePack.stop();
    facePack = null;
  }
  if (target && !facePack) {
    camBusy = true;
    updateButtons();
    try {
      facePack = await startFacePack(camStream);
    } catch (err) {
      console.error(err);
      toast('Não deu pra recortar o fundo. Sua câmera vai num quadrado separado.', { bad: true, ms: 6000 });
      camChoice = 'separate';
      renderCamOptions();
    } finally {
      camBusy = false;
      updateButtons();
    }
  }

  // Onde minha câmera recortada aparece.
  if (facePack && target) {
    if (!myFace || myFace.target !== target) myFace = { target, ...defaultFacePlace(target) };
  } else {
    myFace = null;
  }

  const screenOut = screenStream ? new MediaStream(screenStream.getTracks()) : null;
  const camOut = camStream && !facePack ? new MediaStream(camStream.getVideoTracks()) : null;
  const faceOut = facePack ? new MediaStream([facePack.track]) : null;

  const key = [screenOut, camOut, faceOut].map((s) => (s ? s.getTracks().map((t) => t.id).join('+') : '-')).join('|');
  if (key !== outKey) {
    outKey = key;
    out = { screen: screenOut, cam: camOut, face: faceOut };
    if (out.face) faceStreams.set(myId, out.face);
    else faceStreams.delete(myId);
    renderLocalTiles();

    if (!isLive()) {
      for (const pc of sending.values()) pc.close();
      sending.clear();
      watchers.clear();
    } else {
      // Quem já assiste recebe a nova combinação.
      for (const id of watchers) await startSending(id);
    }
  }
  sendState();
  renderFaces();
  renderPeople();
}

// Lugar inicial: canto de baixo à esquerda, um do lado do outro.
function defaultFacePlace(target) {
  let n = 0;
  for (const p of peers.values()) if (p.face?.target === target) n++;
  const h = 0.42;
  return { x: clamp(0.015 + n * 0.2, 0, 0.85), y: 1 - h, h };
}

// ---------- Recortar o fundo da minha câmera ----------
// Manda a câmera como um vídeo com a imagem na metade esquerda e a "máscara"
// (onde tem pessoa) na metade direita. Quem assiste junta as duas e desenha só a pessoa.

let segmenterPromise = null;

function loadSegmenter() {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import('/vendor/mediapipe/vision_bundle.mjs');
      const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe');
      const make = (delegate) =>
        ImageSegmenter.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: '/models/selfie_segmenter.tflite', delegate },
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        });
      try {
        return await make('GPU');
      } catch (err) {
        console.warn('Recorte pela placa de vídeo falhou, usando o processador', err);
        return await make('CPU');
      }
    })();
    segmenterPromise.catch(() => (segmenterPromise = null));
  }
  return segmenterPromise;
}

async function startFacePack(cam) {
  const segmenter = await loadSegmenter();

  // Cópia da câmera, pra poder parar o recorte sem desligar a câmera.
  const camTrack = cam.getVideoTracks()[0].clone();
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  generator.contentHint = 'motion';
  const writer = generator.writable.getWriter();

  const cs = camTrack.getSettings();
  const aspect = cs.width && cs.height ? cs.width / cs.height : 4 / 3;
  const HH = 360; // altura de cada metade
  const HW = Math.round((HH * aspect) / 2) * 2;
  const packed = new OffscreenCanvas(HW * 2, HH);
  const packedCtx = packed.getContext('2d');

  const SH = 256; // tamanho usado pra achar a pessoa
  const SW = Math.round(SH * aspect);
  const seg = new OffscreenCanvas(SW, SH);
  const segCtx = seg.getContext('2d', { willReadFrequently: true });
  const maskCanvas = new OffscreenCanvas(SW, SH);
  const maskCtx = maskCanvas.getContext('2d');
  const maskImg = maskCtx.createImageData(SW, SH);

  let running = true;
  let lastTs = 0;
  const reader = new MediaStreamTrackProcessor({ track: camTrack }).readable.getReader();

  (async () => {
    while (running) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      const timestamp = frame.timestamp;
      try {
        packedCtx.drawImage(frame, 0, 0, HW, HH);
        segCtx.drawImage(frame, 0, 0, SW, SH);
        frame.close();

        lastTs = Math.max(lastTs + 1, performance.now());
        const result = segmenter.segmentForVideo(seg, lastTs);
        const mask = result.confidenceMasks[0].getAsFloat32Array();
        const px = maskImg.data;
        for (let i = 0; i < mask.length; i++) {
          const v = mask[i] * 255;
          px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = v;
          px[i * 4 + 3] = 255;
        }
        result.close();
        maskCtx.putImageData(maskImg, 0, 0);
        packedCtx.drawImage(maskCanvas, HW, 0, HW, HH);

        if (!running) break;
        await writer.write(new VideoFrame(packed, { timestamp }));
      } catch (err) {
        try {
          frame.close();
        } catch {}
        console.warn('recorte', err);
      }
    }
  })().catch(() => {});

  return {
    cam,
    track: generator,
    stop() {
      running = false;
      reader.cancel().catch(() => {});
      camTrack.stop();
      generator.stop();
    },
  };
}

// ---------- Pessoas recortadas em cima das telas ----------

function renderFaces() {
  // Telas visíveis: a minha (prévia) e as de quem eu assisto.
  const layers = new Map();
  const mine = localTiles.get('screen');
  if (mine && myId) layers.set(myId, mine.faces);
  for (const [id, entry] of receiving) {
    const tile = entry.tiles.get('screen');
    if (tile) layers.set(id, tile.faces);
  }

  const wanted = new Map();
  for (const [owner, stream] of faceStreams) {
    const place = owner === myId ? myFace : peers.get(owner)?.face;
    const layer = place && layers.get(place.target);
    if (layer) wanted.set(owner, { layer, place, stream });
  }

  for (const [owner, ov] of faceOverlays) {
    const w = wanted.get(owner);
    if (!w || w.layer !== ov.layer || w.stream !== ov.stream) {
      ov.destroy();
      faceOverlays.delete(owner);
    }
  }
  for (const [owner, w] of wanted) {
    let ov = faceOverlays.get(owner);
    if (!ov) {
      ov = createFaceOverlay(owner, w.stream, w.layer);
      faceOverlays.set(owner, ov);
    }
    if (!ov.dragging) ov.place(w.place);
  }
}

const VERT = `attribute vec2 p; varying vec2 uv;
void main() { uv = vec2((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;
const FRAG = `precision mediump float; uniform sampler2D t; varying vec2 uv;
void main() {
  vec3 c = texture2D(t, vec2(uv.x * 0.5, uv.y)).rgb;
  float m = texture2D(t, vec2(0.5 + uv.x * 0.5, uv.y)).r;
  float a = smoothstep(0.35, 0.65, m);
  gl_FragColor = vec4(c * a, a);
}`;

function createFaceOverlay(owner, stream, layer) {
  const el = document.createElement('div');
  el.className = 'face';
  el.dataset.owner = owner;
  const canvas = document.createElement('canvas');
  const label = document.createElement('span');
  label.className = 'face-name';
  label.textContent = owner === myId ? 'Você' : peers.get(owner)?.name || '';
  const handle = document.createElement('div');
  handle.className = 'face-resize';
  handle.title = 'Arraste pra mudar o tamanho';
  const square = document.createElement('button');
  square.className = 'face-square';
  square.title = 'Voltar pra quadrado separado';
  setIcon(square, 'square');
  square.addEventListener('pointerdown', (e) => e.stopPropagation());
  square.onclick = () => setCamMode(owner, 'separate');
  const video = document.createElement('video');
  video.className = 'face-src';
  video.disablePictureInPicture = true;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.srcObject = stream;
  el.append(canvas, label, handle, square, video);
  layer.append(el);
  video.play().catch(() => {});

  // Junta imagem + máscara (WebGL) e desenha só a pessoa.
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, preserveDrawingBuffer: true });
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  let alive = true;
  const draw = () => {
    if (!alive) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const w = Math.floor(video.videoWidth / 2);
      const h = video.videoHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        el.style.setProperty('--far', (w / h).toFixed(4));
        gl.viewport(0, 0, w, h);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);

  const ov = {
    layer,
    stream,
    dragging: false,
    pos: { x: 0, y: 0, h: 0.4 },
    place(p) {
      ov.pos = { x: p.x, y: p.y, h: p.h };
      el.style.setProperty('--x', p.x);
      el.style.setProperty('--y', p.y);
      el.style.setProperty('--h', p.h);
    },
    destroy() {
      alive = false;
      video.srcObject = null;
      el.remove();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };

  // Arrastar pra mover; cantinho laranja ou rodinha do mouse pra mudar o tamanho.
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const resizing = e.target === handle;
    const rect = layer.getBoundingClientRect();
    const start = { ...ov.pos };
    const sx = e.clientX;
    const sy = e.clientY;
    ov.dragging = true;
    el.classList.add('dragging');
    const move = (ev) => {
      const dx = (ev.clientX - sx) / rect.width;
      const dy = (ev.clientY - sy) / rect.height;
      const p = resizing
        ? { ...start, h: clamp(start.h + dy, 0.08, 1.2) }
        : { ...start, x: clamp(start.x + dx, -0.5, 0.95), y: clamp(start.y + dy, -0.5, 0.95) };
      ov.place(p);
      moveFace(owner, p, false);
    };
    const up = () => {
      ov.dragging = false;
      el.classList.remove('dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      moveFace(owner, ov.pos, true);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const p = { ...ov.pos, h: clamp(ov.pos.h * Math.exp(-e.deltaY * 0.0015), 0.08, 1.2) };
      ov.place(p);
      moveFace(owner, p, true);
    },
    { passive: false },
  );

  return ov;
}

// Guarda a nova posição e avisa a sala (no máximo ~20 vezes por segundo).
const moveTimers = new Map();
function moveFace(owner, p, now) {
  const place = owner === myId ? myFace : peers.get(owner)?.face;
  if (!place) return;
  Object.assign(place, { x: p.x, y: p.y, h: p.h });
  if (owner === myId) stateSent = JSON.stringify({ live: isLive(), screen: !!screenStream, face: myFace, cut: CAN_CUTOUT });
  const flush = () => {
    moveTimers.delete(owner);
    send({ type: 'face', owner, x: place.x, y: place.y, h: place.h });
  };
  clearTimeout(moveTimers.get(owner));
  if (now) flush();
  else moveTimers.set(owner, setTimeout(flush, 50));
}

// ---------- Enviar pros amigos ----------

async function startSending(viewerId) {
  if (!isLive()) return;
  sending.get(viewerId)?.close();
  const pc = new RTCPeerConnection({ iceServers });
  sending.set(viewerId, pc);

  pc.onicecandidate = (e) => e.candidate && signal(viewerId, { t: 'ice', dir: 's', c: e.candidate });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (sending.get(viewerId) === pc) sending.delete(viewerId);
      pc.close();
    }
    updateViewerCount();
  };

  const streams = {};
  for (const [kind, stream] of Object.entries(out)) {
    if (!stream) continue;
    streams[stream.id] = kind;
    for (const track of stream.getTracks()) pc.addTrack(track, stream);
  }
  await pc.setLocalDescription(await pc.createOffer());
  signal(viewerId, { t: 'offer', sdp: pc.localDescription, streams });
}

async function applyBitrate(pc) {
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    const kind = Object.keys(out).find((k) => out[k]?.getTracks().includes(sender.track));
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      if (kind === 'screen') {
        p.encodings[0].maxBitrate = screenStream?.preset?.bitrate || PRESETS.normal.bitrate;
        p.degradationPreference = screenStream?.isTab ? 'maintain-resolution' : 'balanced';
      } else {
        p.encodings[0].maxBitrate = kind === 'face' ? FACE_BITRATE : CAM_BITRATE;
        // A câmera recortada fica pequena na tela, mas pode ser aumentada: melhor manter a nitidez.
        p.degradationPreference = kind === 'face' ? 'maintain-resolution' : 'balanced';
      }
      await sender.setParameters(p);
    } catch (err) {
      console.warn('bitrate', err);
    }
  }
}

function renderLocalTiles() {
  for (const kind of ['screen', 'cam']) {
    const stream = out[kind];
    let tile = localTiles.get(kind);
    if (!stream) {
      tile?.el.remove();
      localTiles.delete(kind);
      continue;
    }
    if (!tile) {
      tile = makeTile(kind === 'cam' ? 'Você · câmera' : 'Você', true, kind);
      tile.video.muted = true;
      tile.close.title = kind === 'cam' ? 'Desligar câmera' : 'Parar de compartilhar';
      tile.close.onclick = kind === 'cam' ? stopCam : stopScreen;
      tile.owner = () => myId;
      localTiles.set(kind, tile);
    }
    if (tile.video.srcObject !== stream) tile.video.srcObject = stream;
  }
  const grid = $('#grid');
  const cam = localTiles.get('cam');
  const screen = localTiles.get('screen');
  if (cam) grid.prepend(cam.el);
  if (screen) grid.prepend(screen.el);
  layout();
  updateViewerCount();
}

function updateViewerCount() {
  const tile = localTiles.get('screen') || localTiles.get('cam');
  for (const t of localTiles.values()) if (t !== tile) t.info.textContent = '';
  if (!tile) return;
  const n = [...sending.values()].filter((pc) => pc.connectionState === 'connected').length;
  const who = n === 0 ? 'ninguém assistindo' : n === 1 ? '1 assistindo' : `${n} assistindo`;
  const sound = screenStream && tile === localTiles.get('screen') ? screenStream.soundInfo : '';
  tile.info.textContent = `ao vivo · ${who}${sound}`;
}

// ---------- Assistir ----------

function watch(id) {
  closedByMe.delete(id);
  if (!receiving.has(id)) {
    const entry = { pc: null, tiles: new Map() };
    receiving.set(id, entry);
    // Só abre janela de cara se a pessoa estiver mandando a tela ou a câmera em quadrado.
    const p = peers.get(id);
    if (!p || p.screen || !p.face) ensureRemoteTile(id, entry, 'screen').status.textContent = 'Conectando…';
  }
  signal(id, { t: 'watch' });
  renderPeople();
}

function ensureRemoteTile(id, entry, kind) {
  let tile = entry.tiles.get(kind);
  if (tile) return tile;
  const name = peers.get(id)?.name || '…';
  tile = makeTile(kind === 'cam' ? `${name} · câmera` : name, false, kind);
  tile.owner = () => id;
  tile.close.onclick = () => {
    closedByMe.add(id);
    signal(id, { t: 'unwatch' });
    stopWatching(id);
    renderPeople();
  };
  const screenTile = entry.tiles.get('screen');
  if (kind === 'cam' && screenTile) screenTile.el.after(tile.el);
  else $('#grid').append(tile.el);
  entry.tiles.set(kind, tile);
  layout();
  return tile;
}

function stopWatching(id) {
  const entry = receiving.get(id);
  faceStreams.delete(id);
  if (entry) {
    entry.pc?.close();
    for (const tile of entry.tiles.values()) tile.el.remove();
    receiving.delete(id);
  }
  renderFaces();
  layout();
}

async function receiveOffer(from, sdp, streams) {
  if (closedByMe.has(from)) return;
  let entry = receiving.get(from);
  if (!entry) {
    entry = { pc: null, tiles: new Map() };
    receiving.set(from, entry);
  }
  entry.pc?.close();

  // Uma janela pra tela e outra pra câmera em quadrado. A câmera recortada não tem
  // janela: ela é desenhada em cima da tela de alguém.
  const kinds = new Set(streams ? Object.values(streams) : ['screen']);
  for (const [kind, tile] of entry.tiles) {
    if (!kinds.has(kind)) {
      tile.el.remove();
      entry.tiles.delete(kind);
    }
  }
  for (const kind of kinds) if (kind !== 'face') ensureRemoteTile(from, entry, kind);
  if (!kinds.has('face')) faceStreams.delete(from);
  layout();

  const pc = new RTCPeerConnection({ iceServers });
  entry.pc = pc;

  pc.onicecandidate = (e) => e.candidate && signal(from, { t: 'ice', dir: 'v', c: e.candidate });
  pc.ontrack = (e) => {
    const stream = e.streams[0];
    if (!stream) return;
    const kind = streams?.[stream.id] || 'screen';
    if (kind === 'face') {
      faceStreams.set(from, stream);
    } else {
      const tile = ensureRemoteTile(from, entry, kind);
      if (tile.video.srcObject !== stream) tile.video.srcObject = stream;
      playWithSound(tile);
    }
    renderFaces();
  };
  pc.onconnectionstatechange = () => {
    if (entry.pc !== pc) return;
    const s = pc.connectionState;
    let text = '';
    if (s === 'connecting' || s === 'new') text = 'Conectando…';
    else if (s === 'disconnected') text = 'Conexão instável…';
    else if (s === 'failed') text = 'Não conectou. Talvez precise de um servidor TURN.';
    for (const tile of entry.tiles.values()) tile.status.textContent = text;
  };

  await pc.setRemoteDescription(sdp);
  await pc.setLocalDescription(await pc.createAnswer());
  signal(from, { t: 'answer', sdp: pc.localDescription });
  renderFaces();
}

function playWithSound(tile) {
  tile.video.muted = false;
  tile.video.play().catch(() => {
    // O navegador bloqueou o som: toca mudo e mostra o botão.
    tile.video.muted = true;
    tile.video.play().catch(() => {});
    tile.unmute.hidden = false;
  });
}

// ---------- Interface ----------

function makeTile(name, mine, kind) {
  const el = $('#tile-tpl').content.firstElementChild.cloneNode(true);
  const tile = {
    el,
    kind,
    box: el.querySelector('.tile-video'),
    video: el.querySelector('video'),
    faces: el.querySelector('.faces'),
    status: el.querySelector('.overlay-status'),
    name: el.querySelector('.tile-name'),
    info: el.querySelector('.tile-info'),
    stats: el.querySelector('.tile-stats'),
    unmute: el.querySelector('.unmute'),
    volume: el.querySelector('.volume'),
    fs: el.querySelector('.fs'),
    pip: el.querySelector('.pip'),
    pin: el.querySelector('.pin'),
    cut: el.querySelector('.cut'),
    close: el.querySelector('.close'),
  };
  el.classList.toggle('mine', mine);
  // Minha própria prévia nunca vai pra janela flutuante: lá é pra ver os amigos.
  tile.video.disablePictureInPicture = mine;
  tile.pip.onclick = () => togglePip(tile.video);
  el.classList.toggle('cam', kind === 'cam');
  tile.name.textContent = name;

  // A janela pega o formato do vídeo (sem faixas pretas).
  const fit = () => {
    const { videoWidth: w, videoHeight: h } = tile.video;
    if (!w || !h) return;
    const ar = (w / h).toFixed(4);
    if (el.style.getPropertyValue('--ar') === ar) return;
    el.style.setProperty('--ar', ar);
    layout();
  };
  tile.video.addEventListener('loadedmetadata', fit);
  tile.video.addEventListener('resize', fit);
  tile.video.addEventListener('playing', () => (tile.status.textContent = ''));

  tile.unmute.onclick = () => {
    tile.video.muted = false;
    tile.video.play().catch(() => {});
    tile.unmute.hidden = true;
  };
  tile.volume.oninput = () => {
    tile.video.volume = Number(tile.volume.value);
    if (tile.video.volume > 0 && tile.video.muted && !mine) tile.unmute.click();
  };
  // Tela cheia leva junto as pessoas recortadas.
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (tile.box.requestFullscreen) tile.box.requestFullscreen();
    else tile.video.webkitEnterFullscreen?.();
  };
  tile.fs.onclick = fullscreen;
  tile.video.ondblclick = fullscreen;
  el.tile = tile;
  // Recortar a câmera dessa pessoa e pôr em cima de uma tela.
  tile.cut.onclick = () => {
    const target = cutTarget();
    if (target) setCamMode(tile.owner(), 'on:' + target);
  };
  // Fixar: essa janela fica grande, com as outras do lado.
  tile.pin.onclick = () => {
    pinned = pinned === el ? null : el;
    layout();
  };
  // Na apresentação, clicar numa janela pequena leva ela pra tela grande.
  el.addEventListener('click', (e) => {
    if (!el.classList.contains('strip')) return;
    if (e.target.closest('button, input, .face')) return;
    pinned = el;
    layout();
  });
  return tile;
}

// ---------- Janela flutuante (picture-in-picture) ----------

let pipChoice = null; // último vídeo que a pessoa escolheu pôr na janela flutuante

async function togglePip(video) {
  try {
    if (document.pictureInPictureElement === video) {
      pipChoice = null;
      await document.exitPictureInPicture();
    } else {
      pipChoice = video;
      await video.requestPictureInPicture();
    }
  } catch (err) {
    toast('Não deu pra abrir a janela flutuante: ' + err.message, { bad: true, ms: 5000 });
  }
}

// Qual vídeo vai pra janela flutuante quando o Chrome abre ela sozinho:
// o último escolhido; se não, a tela de um amigo; se não, a câmera de um amigo.
function pipTarget() {
  const ok = (v) => v && v.isConnected && v.srcObject && v.videoWidth > 0;
  if (ok(pipChoice)) return pipChoice;
  const screens = [...document.querySelectorAll('.tile:not(.mine):not(.cam) video')];
  const cams = [...document.querySelectorAll('.tile.cam:not(.mine) video')];
  return [...screens, ...cams].find(ok) || null;
}

try {
  navigator.mediaSession?.setActionHandler('enterpictureinpicture', async () => {
    const v = pipTarget();
    if (v) await v.requestPictureInPicture();
  });
} catch {}

// ---------- Mudar onde a câmera de alguém aparece ----------
// Qualquer um pode recortar a câmera de alguém (pôr em cima de uma tela) ou voltar
// ela pra quadrado. O pedido vai pro navegador do dono, que é quem faz o recorte.

const screenOwners = () => [...(screenStream && myId ? [myId] : []), ...[...peers.values()].filter((p) => p.screen).map((p) => p.id)];

// Em qual tela pôr a pessoa recortada: a que está grande; se não, a de alguém que eu assisto; se não, qualquer uma.
function cutTarget() {
  const owners = screenOwners();
  const main = document.querySelector('#grid .tile.main:not(.cam)');
  const mainOwner = main?.tile?.owner?.();
  if (owners.includes(mainOwner)) return mainOwner;
  return owners.find((id) => receiving.get(id)?.tiles.has('screen')) || owners[0] || null;
}

function canCut(owner) {
  return owner === myId ? CAN_CUTOUT : !!peers.get(owner)?.cut;
}

function updateCutButton(t) {
  const tile = t.tile;
  if (!tile?.cut) return;
  const owner = tile.owner?.();
  const show = tile.kind === 'cam' && !!owner && canCut(owner) && !!cutTarget();
  tile.cut.hidden = !show;
  if (show) {
    const target = cutTarget();
    const where = target === owner ? 'na própria tela' : target === myId ? 'na sua tela' : `na tela de ${peers.get(target)?.name || ''}`;
    tile.cut.title = `Recortar e pôr ${where}`;
  }
}

function setCamMode(owner, choice) {
  if (owner === myId) applyCamChoice(choice, null);
  else signal(owner, { t: 'cam-mode', choice });
}

// Aplica a escolha (minha ou de um amigo) de onde minha câmera aparece.
function applyCamChoice(choice, byName) {
  if (!camStream) return;
  if (choice !== 'separate') {
    const target = choice.startsWith('on:') ? choice.slice(3) : '';
    const ok = CAN_CUTOUT && (target === myId ? !!screenStream : !!peers.get(target)?.screen);
    if (!ok) return;
  }
  if (choice === camChoice) return;
  camChoice = choice;
  renderCamOptions();
  refreshOutputs();
  if (byName) {
    const where = choice === 'separate' ? 'num quadrado separado' : 'recortada em cima da tela';
    toast(`${byName} colocou sua câmera ${where}`);
  }
}

// ---------- Layout das janelas ----------
// Mosaico: todo mundo do mesmo tamanho. Apresentação: uma janela grande e o resto
// numa faixa do lado. Automático: apresentação quando alguém compartilha a tela.
// Fixar (o alfinete) sempre manda aquela janela pra tela grande.

let layoutMode = ['auto', 'grid', 'presentation'].includes(localStorage.getItem('telao-layout'))
  ? localStorage.getItem('telao-layout')
  : 'auto';
let showMine = localStorage.getItem('telao-minha-previa') !== 'nao';
let pinned = null; // janela fixada na tela grande

function setupLayoutControls() {
  for (const b of document.querySelectorAll('.layout-opt')) {
    b.onclick = () => {
      layoutMode = b.dataset.layout;
      localStorage.setItem('telao-layout', layoutMode);
      pinned = null;
      layout();
    };
  }
  const mine = $('#show-mine');
  mine.checked = showMine;
  mine.onchange = () => {
    showMine = mine.checked;
    localStorage.setItem('telao-minha-previa', showMine ? 'sim' : 'nao');
    layout();
  };
  new ResizeObserver(() => layout()).observe($('#stage'));
}

const PAD = 12;
const GAP = 10;
const arOf = (t) => parseFloat(t.style.getPropertyValue('--ar')) || 16 / 9;
const isScreen = (t) => !t.classList.contains('cam');
const isRemote = (t) => !t.classList.contains('mine');

// Maior retângulo com essa proporção dentro da caixa, centralizado.
function fitBox(ar, x, y, w, h) {
  let fw = w;
  let fh = w / ar;
  if (fh > h) {
    fh = h;
    fw = h * ar;
  }
  return { x: x + (w - fw) / 2, y: y + (h - fh) / 2, w: fw, h: fh };
}

// Mosaico: acha o número de colunas que deixa as janelas maiores.
function gridRects(tiles, x, y, w, h) {
  const n = tiles.length;
  const rects = new Map();
  if (n === 1) {
    rects.set(tiles[0], fitBox(arOf(tiles[0]), x, y, w, h));
    return rects;
  }
  const AR = 16 / 9;
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cw = (w - GAP * (cols - 1)) / cols;
    const ch = (h - GAP * (rows - 1)) / rows;
    const tw = Math.min(cw, ch * AR);
    if (!best || tw > best.tw) best = { cols, rows, tw, th: tw / AR };
  }
  const { cols, rows, tw, th } = best;
  const top = y + (h - (rows * th + (rows - 1) * GAP)) / 2;
  tiles.forEach((t, i) => {
    const row = Math.floor(i / cols);
    const inRow = row === rows - 1 ? n - row * cols : cols;
    const left = x + (w - (inRow * tw + (inRow - 1) * GAP)) / 2;
    rects.set(t, { x: left + (i % cols) * (tw + GAP), y: top + row * (th + GAP), w: tw, h: th });
  });
  return rects;
}

// Apresentação: a principal grande e as outras numa faixa (do lado ou embaixo, no celular).
function presentationRects(main, others, x, y, w, h) {
  const rects = new Map();
  const AR = 16 / 9;
  const n = others.length;
  if (w >= 720) {
    const sw = clamp(w * 0.2, 180, 300);
    rects.set(main, fitBox(arOf(main), x, y, w - sw - GAP, h));
    let th = sw / AR;
    if (n * th + (n - 1) * GAP > h) th = (h - (n - 1) * GAP) / n;
    const tw = th * AR;
    const sx = x + w - sw + (sw - tw) / 2;
    const sy = y + (h - (n * th + (n - 1) * GAP)) / 2;
    others.forEach((t, i) => rects.set(t, { x: sx, y: sy + i * (th + GAP), w: tw, h: th, strip: true }));
  } else {
    // Tela estreita (celular): a principal em cima e as outras em mosaico no espaço que sobra.
    const m = fitBox(arOf(main), x, y, w, h * 0.6);
    m.y = y;
    rects.set(main, m);
    const top = y + m.h + GAP;
    for (const [t, r] of gridRects(others, x, top, w, y + h - top)) rects.set(t, { ...r, y: Math.max(r.y, top), strip: true });
  }
  return rects;
}

function chooseMain(visible) {
  if (visible.length < 2) return null;
  if (pinned && visible.includes(pinned)) return pinned;
  if (layoutMode === 'grid') return null;
  const screen = visible.find((t) => isRemote(t) && isScreen(t)) || visible.find(isScreen);
  if (layoutMode === 'auto') return screen || null;
  return screen || visible.find(isRemote) || visible[0];
}

function layout() {
  for (const b of document.querySelectorAll('.layout-opt')) b.classList.toggle('on', b.dataset.layout === layoutMode);
  const stage = $('#stage');
  const tiles = [...$('#grid').children];
  if (pinned && !pinned.isConnected) pinned = null;
  const visible = tiles.filter((t) => showMine || !t.classList.contains('mine'));
  $('#empty').hidden = visible.length > 0;
  if (!visible.length) renderEmptyWatch();

  const main = chooseMain(visible);
  const x = PAD;
  const y = PAD;
  const w = Math.max(0, stage.clientWidth - 2 * PAD);
  const h = Math.max(0, stage.clientHeight - 2 * PAD);
  const rects = !visible.length
    ? new Map()
    : main
      ? presentationRects(main, visible.filter((t) => t !== main), x, y, w, h)
      : gridRects(visible, x, y, w, h);

  for (const t of tiles) {
    const r = rects.get(t);
    t.classList.toggle('hidden', !r);
    t.classList.toggle('pinned', t === pinned && !!r);
    const pin = t.querySelector('.act.pin');
    if (pin) pin.title = t === pinned ? 'Desafixar' : 'Fixar na tela grande';
    updateCutButton(t);
    if (!r) {
      delete t.dataset.placed;
      continue;
    }
    t.classList.toggle('main', t === main);
    t.classList.toggle('strip', !!r.strip);
    t.classList.toggle('small', r.w < 300);
    // Na primeira vez a janela aparece direto no lugar, sem deslizar.
    const first = !t.dataset.placed;
    if (first) t.style.transition = 'none';
    t.style.left = r.x + 'px';
    t.style.top = r.y + 'px';
    t.style.width = r.w + 'px';
    t.style.height = r.h + 'px';
    if (first) {
      t.offsetWidth;
      t.style.transition = '';
      t.dataset.placed = '1';
    }
  }
}

// Tela vazia: se alguém está ao vivo e eu fechei, mostra o botão pra assistir.
function renderEmptyWatch() {
  const box = $('#empty-watch');
  box.textContent = '';
  const live = [...peers.values()].filter((p) => p.live && !receiving.has(p.id));
  $('.empty-title').textContent = live.length
    ? live.length === 1
      ? `${live[0].name} está ao vivo`
      : `${live.length} pessoas ao vivo`
    : 'Ninguém está transmitindo agora';
  for (const p of live) {
    const b = document.createElement('button');
    b.innerHTML = '<span class="live-dot"></span><span></span>';
    b.lastChild.textContent = `Assistir ${p.name}`;
    b.onclick = () => watch(p.id);
    box.append(b);
  }
}

// Avatar com a inicial e uma cor tirada do nome.
function avatar(name) {
  const a = document.createElement('span');
  a.className = 'avatar';
  a.textContent = (name.trim()[0] || '?').toUpperCase();
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  a.style.background = `hsl(${hash % 360} 70% 72%)`;
  return a;
}

function personRow(name, status, live) {
  const li = document.createElement('li');
  const who = document.createElement('span');
  who.className = 'who';
  who.innerHTML = '<strong></strong><span></span>';
  who.querySelector('strong').textContent = name;
  const st = who.querySelector('span');
  st.textContent = status;
  st.classList.toggle('live', live);
  li.append(avatar(name), who);
  return li;
}

const statusOf = (screen, live) => (screen ? 'transmitindo a tela' : live ? 'com a câmera ligada' : 'na sala');

function renderPeople() {
  $('#people-count').textContent = peers.size + 1;
  for (const t of document.querySelectorAll('#grid .tile')) updateCutButton(t);
  if (!$('#empty').hidden) renderEmptyWatch();
  const list = $('#people');
  list.textContent = '';
  list.append(personRow(`${myName} (você)`, statusOf(!!screenStream, isLive()), isLive()));
  for (const p of peers.values()) {
    const li = personRow(p.name, statusOf(p.screen, p.live), p.live);
    if (p.live && !receiving.has(p.id)) {
      const b = document.createElement('button');
      b.textContent = 'Assistir';
      b.onclick = () => watch(p.id);
      li.append(b);
    }
    list.append(li);
  }
}

// ---------- Qualidade real (pra saber o que está acontecendo) ----------

const LIMIT = { cpu: 'limitado pelo PC', bandwidth: 'limitado pela internet' };

async function statsOf(senderOrReceiver, type) {
  const report = await senderOrReceiver.getStats();
  for (const r of report.values()) if (r.type === type && r.frameWidth) return r;
  return null;
}

function describe(r, sending) {
  let text = `${sending ? 'enviando ' : ''}${r.frameWidth}×${r.frameHeight} · ${Math.round(r.framesPerSecond || 0)} fps`;
  if (sending && LIMIT[r.qualityLimitationReason]) text += ` · ${LIMIT[r.qualityLimitationReason]}`;
  return text;
}

async function updateStats() {
  const pc = [...sending.values()].find((p) => p.connectionState === 'connected');
  for (const [kind, tile] of localTiles) {
    const track = out[kind]?.getVideoTracks()[0];
    const sender = pc?.getSenders().find((s) => s.track && s.track === track);
    const r = sender && (await statsOf(sender, 'outbound-rtp').catch(() => null));
    tile.stats.textContent = r ? describe(r, true) : '';
  }
  for (const { pc: rpc, tiles } of receiving.values()) {
    for (const tile of tiles.values()) {
      const track = tile.video.srcObject?.getVideoTracks?.()[0];
      const receiver = rpc?.connectionState === 'connected' && rpc.getReceivers().find((r) => r.track === track);
      const r = receiver && (await statsOf(receiver, 'inbound-rtp').catch(() => null));
      tile.stats.textContent = r ? describe(r, false) : '';
    }
  }
}
setInterval(() => updateStats().catch(() => {}), 2000);

// ---------- Início ----------

injectIcons(document);
injectIcons($('#tile-tpl').content);
if (!room) showHome();
else showJoin();
