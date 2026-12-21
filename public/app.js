// Telão — parte do navegador.
// Quem transmite manda o vídeo direto pra cada amigo que está assistindo (WebRTC).

const $ = (s) => document.querySelector(s);

const PRESETS = {
  leve: { w: 854, h: 480, fps: 30, bitrate: 1_200_000 },
  normal: { w: 1280, h: 720, fps: 30, bitrate: 2_500_000 },
};

const cleanRoom = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
const randomRoom = () => 'sala-' + Math.random().toString(36).slice(2, 7);

const params = new URLSearchParams(location.search);
const room = cleanRoom(params.get('sala'));

let ws = null;
let myId = null;
let myName = '';
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let localStream = null;
let localTile = null;
let msgChain = Promise.resolve();

const peers = new Map(); // id -> { id, name, live }
const sending = new Map(); // id do amigo -> RTCPeerConnection (eu transmitindo pra ele)
const receiving = new Map(); // id de quem transmite -> { pc, tile }
const closedByMe = new Set(); // transmissões que eu fechei (não reabrir sozinho)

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

  $('#copy-btn').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      flash($('#copy-btn'), 'Copiado!');
    } catch {
      prompt('Copie o link:', location.href);
    }
  };

  const btn = $('#stream-btn');
  if (!navigator.mediaDevices?.getDisplayMedia) {
    btn.disabled = true;
    btn.textContent = 'Transmitir só no PC';
    $('#quality').hidden = true;
  }
  btn.onclick = () => (localStream ? stopStream() : startStream());

  connect();
}

function flash(el, text) {
  const old = el.textContent;
  el.textContent = text;
  setTimeout(() => (el.textContent = old), 1500);
}

function setStatus(text, bad = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('bad', bad);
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
  for (const id of [...receiving.keys()]) stopWatching(id);
  peers.clear();
  renderPeople();
  updateViewerCount();
}

async function handle(msg) {
  switch (msg.type) {
    case 'welcome':
      myId = msg.id;
      setStatus('');
      peers.clear();
      for (const p of msg.peers) peers.set(p.id, p);
      if (localStream) send({ type: 'live', live: true });
      for (const p of msg.peers) if (p.live && !closedByMe.has(p.id)) watch(p.id);
      renderPeople();
      break;

    case 'peer-joined':
      peers.set(msg.peer.id, msg.peer);
      renderPeople();
      break;

    case 'peer-updated': {
      const p = msg.peer;
      peers.set(p.id, p);
      if (p.live && !receiving.has(p.id) && !closedByMe.has(p.id)) watch(p.id);
      if (!p.live) {
        closedByMe.delete(p.id);
        stopWatching(p.id);
      }
      renderPeople();
      break;
    }

    case 'peer-left':
      peers.delete(msg.id);
      closedByMe.delete(msg.id);
      sending.get(msg.id)?.close();
      sending.delete(msg.id);
      stopWatching(msg.id);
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
      await startSending(from);
      break;
    case 'unwatch':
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

    // --- Chegou em quem assiste ---
    case 'offer':
      await receiveOffer(from, d.sdp);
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

// ---------- Transmitir ----------

async function startStream() {
  const q = PRESETS[$('#quality').value] || PRESETS.normal;
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { max: q.w },
        height: { max: q.h },
        frameRate: { ideal: q.fps, max: q.fps },
      },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Som do sistema traria junto as vozes do Discord (eco). Só a guia tem som.
      systemAudio: 'exclude',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    if (err.name !== 'NotAllowedError') alert('Não deu pra começar a transmissão: ' + err.message);
    localStream = null;
    return;
  }
  localStream.preset = q;
  localStream.isTab = false;

  // Se não for uma guia do Chrome, descarta qualquer som pra não levar o Discord junto.
  const surface = localStream.getVideoTracks()[0].getSettings().displaySurface;
  const isTab = surface === 'browser';
  localStream.isTab = isTab;
  if (!isTab) {
    for (const t of localStream.getAudioTracks()) {
      t.stop();
      localStream.removeTrack(t);
    }
  }

  const video = localStream.getVideoTracks()[0];
  // Guia (site, YouTube): manter nitidez. Tela/janela (jogo): equilibrar nitidez e fluidez.
  video.contentHint = isTab ? 'detail' : 'motion';
  video.onended = () => stopStream(); // clicou em "Parar de compartilhar" no Chrome

  localTile = makeTile('Você', true);
  localTile.video.muted = true;
  localTile.video.srcObject = localStream;
  localTile.close.title = 'Parar transmissão';
  localTile.close.onclick = () => stopStream();
  const hasAudio = localStream.getAudioTracks().length > 0;
  localTile.info.dataset.audio = hasAudio ? ' · com som' : isTab ? ' · sem som' : ' · sem som (só guias têm som)';
  $('#grid').prepend(localTile.el);
  updateViewerCount();
  updateEmpty();

  const btn = $('#stream-btn');
  btn.textContent = 'Parar transmissão';
  btn.classList.add('stop');
  $('#quality').disabled = true;

  send({ type: 'live', live: true });
}

function stopStream() {
  if (!localStream) return;
  for (const t of localStream.getTracks()) t.stop();
  localStream = null;
  for (const pc of sending.values()) pc.close();
  sending.clear();
  localTile?.el.remove();
  localTile = null;
  updateEmpty();

  const btn = $('#stream-btn');
  btn.textContent = 'Transmitir';
  btn.classList.remove('stop');
  $('#quality').disabled = false;

  send({ type: 'live', live: false });
}

async function startSending(viewerId) {
  if (!localStream) return;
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

  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  await pc.setLocalDescription(await pc.createOffer());
  signal(viewerId, { t: 'offer', sdp: pc.localDescription });
}

async function applyBitrate(pc) {
  const max = localStream?.preset?.bitrate;
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = max;
      p.degradationPreference = localStream?.isTab ? 'maintain-resolution' : 'balanced';
      await sender.setParameters(p);
    } catch (err) {
      console.warn('bitrate', err);
    }
  }
}

function updateViewerCount() {
  if (!localTile) return;
  const n = [...sending.values()].filter((pc) => pc.connectionState === 'connected').length;
  const who = n === 0 ? 'ninguém assistindo' : n === 1 ? '1 assistindo' : `${n} assistindo`;
  localTile.info.textContent = `ao vivo · ${who}${localTile.info.dataset.audio || ''}`;
}

// ---------- Assistir ----------

function watch(id) {
  closedByMe.delete(id);
  if (!receiving.has(id)) {
    const tile = makeTile(peers.get(id)?.name || '…', false);
    tile.status.textContent = 'Conectando…';
    tile.close.onclick = () => {
      closedByMe.add(id);
      signal(id, { t: 'unwatch' });
      stopWatching(id);
      renderPeople();
    };
    $('#grid').append(tile.el);
    receiving.set(id, { pc: null, tile });
    updateEmpty();
  }
  signal(id, { t: 'watch' });
  renderPeople();
}

function stopWatching(id) {
  const entry = receiving.get(id);
  if (!entry) return;
  entry.pc?.close();
  entry.tile.el.remove();
  receiving.delete(id);
  updateEmpty();
}

async function receiveOffer(from, sdp) {
  let entry = receiving.get(from);
  if (!entry) {
    if (closedByMe.has(from)) return;
    watchTileOnly(from);
    entry = receiving.get(from);
  }
  entry.pc?.close();

  const pc = new RTCPeerConnection({ iceServers });
  entry.pc = pc;
  const tile = entry.tile;

  pc.onicecandidate = (e) => e.candidate && signal(from, { t: 'ice', dir: 'v', c: e.candidate });
  pc.ontrack = (e) => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (tile.video.srcObject !== stream) tile.video.srcObject = stream;
    playWithSound(tile);
  };
  pc.onconnectionstatechange = () => {
    if (entry.pc !== pc) return;
    const s = pc.connectionState;
    if (s === 'connected') tile.status.textContent = '';
    else if (s === 'connecting' || s === 'new') tile.status.textContent = 'Conectando…';
    else if (s === 'disconnected') tile.status.textContent = 'Conexão instável…';
    else if (s === 'failed') {
      tile.status.textContent = 'Não conectou. Talvez precise de um servidor TURN.';
    }
  };

  await pc.setRemoteDescription(sdp);
  await pc.setLocalDescription(await pc.createAnswer());
  signal(from, { t: 'answer', sdp: pc.localDescription });
}

// Caso raro: chegou uma oferta antes de eu ter criado a janela.
function watchTileOnly(id) {
  const tile = makeTile(peers.get(id)?.name || '…', false);
  tile.close.onclick = () => {
    closedByMe.add(id);
    signal(id, { t: 'unwatch' });
    stopWatching(id);
    renderPeople();
  };
  $('#grid').append(tile.el);
  receiving.set(id, { pc: null, tile });
  updateEmpty();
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

function makeTile(name, mine) {
  const el = $('#tile-tpl').content.firstElementChild.cloneNode(true);
  const tile = {
    el,
    video: el.querySelector('video'),
    status: el.querySelector('.overlay-status'),
    name: el.querySelector('.tile-name'),
    info: el.querySelector('.tile-info'),
    stats: el.querySelector('.tile-stats'),
    unmute: el.querySelector('.unmute'),
    volume: el.querySelector('.volume'),
    fs: el.querySelector('.fs'),
    close: el.querySelector('.close'),
  };
  el.classList.toggle('mine', mine);
  tile.name.textContent = name;

  tile.unmute.onclick = () => {
    tile.video.muted = false;
    tile.video.play().catch(() => {});
    tile.unmute.hidden = true;
  };
  tile.volume.oninput = () => {
    tile.video.volume = Number(tile.volume.value);
    if (tile.video.volume > 0 && tile.video.muted && !mine) tile.unmute.click();
  };
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else (tile.video.requestFullscreen || tile.video.webkitEnterFullscreen)?.call(tile.video);
  };
  tile.fs.onclick = fullscreen;
  tile.video.ondblclick = fullscreen;
  return tile;
}

function updateEmpty() {
  $('#empty').hidden = $('#grid').children.length > 0;
}

function renderPeople() {
  const list = $('#people');
  list.textContent = '';

  const me = document.createElement('li');
  me.innerHTML = '<span class="pname"></span>';
  me.querySelector('.pname').textContent = `${myName} (você)`;
  if (localStream) me.append(badge());
  list.append(me);

  for (const p of peers.values()) {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'pname';
    n.textContent = p.name;
    li.append(n);
    if (p.live) {
      li.append(badge());
      if (!receiving.has(p.id)) {
        const b = document.createElement('button');
        b.textContent = 'Assistir';
        b.onclick = () => watch(p.id);
        li.append(b);
      }
    }
    list.append(li);
  }
}

function badge() {
  const b = document.createElement('span');
  b.className = 'badge';
  b.textContent = 'AO VIVO';
  return b;
}

// ---------- Qualidade real (pra saber o que está acontecendo) ----------

const LIMIT = { cpu: 'limitado pelo PC', bandwidth: 'limitado pela internet' };

async function videoStats(pc, type) {
  const report = await pc.getStats();
  for (const r of report.values()) {
    if (r.type === type && r.kind === 'video' && r.frameWidth) return r;
  }
  return null;
}

async function updateStats() {
  if (localTile) {
    const pc = [...sending.values()].find((p) => p.connectionState === 'connected');
    const r = pc && (await videoStats(pc, 'outbound-rtp').catch(() => null));
    let text = '';
    if (r) {
      text = `enviando ${r.frameWidth}×${r.frameHeight} · ${Math.round(r.framesPerSecond || 0)} fps`;
      if (LIMIT[r.qualityLimitationReason]) text += ` · ${LIMIT[r.qualityLimitationReason]}`;
    }
    if (localTile) localTile.stats.textContent = text;
  }
  for (const { pc, tile } of receiving.values()) {
    const r = pc?.connectionState === 'connected' && (await videoStats(pc, 'inbound-rtp').catch(() => null));
    tile.stats.textContent = r ? `${r.frameWidth}×${r.frameHeight} · ${Math.round(r.framesPerSecond || 0)} fps` : '';
  }
}
setInterval(() => updateStats().catch(() => {}), 2000);

// ---------- Início ----------

if (!room) showHome();
else showJoin();
