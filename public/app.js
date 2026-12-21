// Telão — parte do navegador.
// Quem transmite manda o vídeo direto pra cada amigo que está assistindo (WebRTC).
// Cada pessoa pode mandar a tela e a câmera. A câmera pode ir num quadrado
// separado ou recortada (sem o fundo) por cima da tela.

const $ = (s) => document.querySelector(s);

const PRESETS = {
  leve: { w: 854, h: 480, fps: 30, bitrate: 1_200_000 },
  normal: { w: 1280, h: 720, fps: 30, bitrate: 2_500_000 },
};
const CAM_BITRATE = 600_000;

// Recortar o fundo precisa de recursos que só o Chrome e o Edge têm.
const CAN_CUTOUT =
  'MediaStreamTrackProcessor' in window && 'MediaStreamTrackGenerator' in window && 'OffscreenCanvas' in window;

const cleanRoom = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
const randomRoom = () => 'sala-' + Math.random().toString(36).slice(2, 7);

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
let cutout = null; // montagem da tela + câmera recortada
let out = { screen: null, cam: null }; // o que está sendo enviado pros amigos
let outKey = '';
let liveSent = false;
let refreshChain = Promise.resolve();

const peers = new Map(); // id -> { id, name, live }
const watchers = new Set(); // amigos que pediram pra assistir minha transmissão
const sending = new Map(); // id do amigo -> RTCPeerConnection
const receiving = new Map(); // id de quem transmite -> { pc, tiles: Map(tipo -> janela) }
const closedByMe = new Set(); // transmissões que eu fechei (não reabrir sozinho)
const localTiles = new Map(); // tipo -> janela com a prévia do que eu mando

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

  const streamBtn = $('#stream-btn');
  if (!navigator.mediaDevices?.getDisplayMedia) {
    streamBtn.disabled = true;
    streamBtn.textContent = 'Transmitir só no PC';
    $('#quality').hidden = true;
  }
  streamBtn.onclick = () => (screenStream ? stopScreen() : startScreen());

  const camBtn = $('#cam-btn');
  if (!navigator.mediaDevices?.getUserMedia) camBtn.hidden = true;
  camBtn.onclick = () => (camStream ? stopCam() : startCam());

  const mode = $('#cam-mode');
  if (!CAN_CUTOUT) {
    mode.value = 'separate';
    mode.querySelector('[value="overlay"]').disabled = true;
  } else {
    mode.value = localStorage.getItem('telao-cam-modo') || 'overlay';
  }
  mode.onchange = () => {
    localStorage.setItem('telao-cam-modo', mode.value);
    refreshOutputs();
  };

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
  watchers.clear();
  for (const id of [...receiving.keys()]) stopWatching(id);
  peers.clear();
  liveSent = false;
  renderPeople();
  updateViewerCount();
}

const isLive = () => !!(out.screen || out.cam);

async function handle(msg) {
  switch (msg.type) {
    case 'welcome':
      myId = msg.id;
      setStatus('');
      peers.clear();
      for (const p of msg.peers) peers.set(p.id, p);
      if (isLive()) {
        send({ type: 'live', live: true });
        liveSent = true;
      }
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
      watchers.delete(msg.id);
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
  const q = PRESETS[$('#quality').value] || PRESETS.normal;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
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
    return;
  }

  const video = stream.getVideoTracks()[0];
  const isTab = video.getSettings().displaySurface === 'browser';
  // Se não for uma guia do Chrome, descarta qualquer som pra não levar o Discord junto.
  if (!isTab) {
    for (const t of stream.getAudioTracks()) {
      t.stop();
      stream.removeTrack(t);
    }
  }
  // Guia (site, YouTube): manter nitidez. Tela/janela (jogo): equilibrar nitidez e fluidez.
  video.contentHint = isTab ? 'detail' : 'motion';
  video.onended = () => stopScreen(); // clicou em "Parar de compartilhar" no Chrome

  stream.preset = q;
  stream.isTab = isTab;
  screenStream = stream;
  $('#stream-btn').textContent = 'Parar tela';
  $('#stream-btn').classList.add('stop');
  $('#quality').disabled = true;
  await refreshOutputs();
}

function stopScreen() {
  if (!screenStream) return;
  for (const t of screenStream.getTracks()) t.stop();
  screenStream = null;
  $('#stream-btn').textContent = 'Transmitir tela';
  $('#stream-btn').classList.remove('stop');
  $('#quality').disabled = false;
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
    if (err.name === 'NotAllowedError') alert('O navegador não deixou usar a câmera. Libere no cadeado ao lado do endereço do site.');
    else alert('Não deu pra ligar a câmera: ' + err.message);
    return;
  }
  const t = camStream.getVideoTracks()[0];
  t.contentHint = 'motion';
  t.onended = () => stopCam();
  $('#cam-btn').textContent = 'Desligar câmera';
  $('#cam-btn').classList.add('on');
  await refreshOutputs();
}

function stopCam() {
  if (!camStream) return;
  for (const t of camStream.getTracks()) t.stop();
  camStream = null;
  $('#cam-btn').textContent = 'Ligar câmera';
  $('#cam-btn').classList.remove('on');
  refreshOutputs();
}

// Decide o que mandar (tela, câmera, ou tela com a câmera recortada em cima)
// e reconecta quem está assistindo quando isso muda.
function refreshOutputs() {
  refreshChain = refreshChain.then(doRefresh).catch((err) => console.error(err));
  return refreshChain;
}

async function doRefresh() {
  const wantCutout = !!(screenStream && camStream && CAN_CUTOUT && $('#cam-mode').value === 'overlay');
  const sameSources =
    cutout && cutout.screen === screenStream && cutout.cam === camStream;

  if (cutout && (!wantCutout || !sameSources)) {
    cutout.stop();
    cutout = null;
  }
  if (wantCutout && !cutout) {
    const btn = $('#cam-btn');
    btn.textContent = 'Carregando recorte…';
    btn.disabled = true;
    try {
      cutout = await startCutout(screenStream, camStream);
    } catch (err) {
      console.error(err);
      alert('Não deu pra recortar o fundo da câmera. Ela vai aparecer num quadrado separado.\n\n' + err.message);
      $('#cam-mode').value = 'separate';
    } finally {
      btn.disabled = false;
      btn.textContent = camStream ? 'Desligar câmera' : 'Ligar câmera';
    }
  }

  let screenOut = null;
  let camOut = null;
  if (screenStream) {
    const video = cutout ? cutout.track : screenStream.getVideoTracks()[0];
    screenOut = new MediaStream([video, ...screenStream.getAudioTracks()]);
  }
  if (camStream && !cutout) camOut = new MediaStream(camStream.getVideoTracks());

  const key = [screenOut, camOut].map((s) => (s ? s.getTracks().map((t) => t.id).join('+') : '-')).join('|');
  if (key === outKey) return;
  outKey = key;
  out = { screen: screenOut, cam: camOut };

  renderLocalTiles();

  const live = isLive();
  if (!live) {
    for (const pc of sending.values()) pc.close();
    sending.clear();
    watchers.clear();
  } else {
    // Quem já assiste recebe a nova combinação.
    for (const id of watchers) await startSending(id);
  }
  if (live !== liveSent) {
    send({ type: 'live', live });
    liveSent = live;
  }
  renderPeople();
}

// ---------- Câmera recortada (sem fundo) em cima da tela ----------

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

async function startCutout(screen, cam) {
  const segmenter = await loadSegmenter();

  // Cópias das faixas, pra poder parar a montagem sem desligar a tela nem a câmera.
  const screenTrack = screen.getVideoTracks()[0].clone();
  const camTrack = cam.getVideoTracks()[0].clone();
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  generator.contentHint = screen.isTab ? 'detail' : 'motion';
  const writer = generator.writable.getWriter();

  const ss = screenTrack.getSettings();
  let W = ss.width || 1280;
  let H = ss.height || 720;
  const outCanvas = new OffscreenCanvas(W, H);
  const outCtx = outCanvas.getContext('2d');
  const screenCanvas = new OffscreenCanvas(W, H);
  const screenCtx = screenCanvas.getContext('2d');
  let hasScreen = false;

  const cs = camTrack.getSettings();
  const camAspect = cs.width && cs.height ? cs.width / cs.height : 4 / 3;
  const SH = 256;
  const SW = Math.round(SH * camAspect);
  const segCanvas = new OffscreenCanvas(SW, SH);
  const segCtx = segCanvas.getContext('2d', { willReadFrequently: true });
  const person = new OffscreenCanvas(SW, SH);
  const personCtx = person.getContext('2d');

  let running = true;
  let lastTs = 0;

  // Guarda sempre o último quadro da tela.
  const screenReader = new MediaStreamTrackProcessor({ track: screenTrack }).readable.getReader();
  (async () => {
    while (running) {
      const { value: frame, done } = await screenReader.read();
      if (done) break;
      if (frame.displayWidth !== W || frame.displayHeight !== H) {
        W = frame.displayWidth;
        H = frame.displayHeight;
        outCanvas.width = screenCanvas.width = W;
        outCanvas.height = screenCanvas.height = H;
      }
      screenCtx.drawImage(frame, 0, 0, W, H);
      frame.close();
      hasScreen = true;
    }
  })().catch(() => {});

  // A cada quadro da câmera: recorta a pessoa e monta por cima da tela.
  // (Usa o ritmo da câmera, então funciona mesmo com a guia do Telão em segundo plano.)
  const camReader = new MediaStreamTrackProcessor({ track: camTrack }).readable.getReader();
  (async () => {
    while (running) {
      const { value: frame, done } = await camReader.read();
      if (done) break;
      const timestamp = frame.timestamp;
      try {
        segCtx.drawImage(frame, 0, 0, SW, SH);
        frame.close();

        lastTs = Math.max(lastTs + 1, performance.now());
        const result = segmenter.segmentForVideo(segCanvas, lastTs);
        const mask = result.confidenceMasks[0].getAsFloat32Array();
        const img = segCtx.getImageData(0, 0, SW, SH);
        const px = img.data;
        for (let i = 0; i < mask.length; i++) {
          // Borda suave entre a pessoa e o fundo.
          const a = (mask[i] - 0.35) / 0.3;
          px[i * 4 + 3] = a <= 0 ? 0 : a >= 1 ? 255 : a * 255;
        }
        result.close();
        personCtx.putImageData(img, 0, 0);

        if (!hasScreen || !running) continue;
        outCtx.drawImage(screenCanvas, 0, 0);
        const ph = Math.round(H * 0.42);
        const pw = Math.round((ph * SW) / SH);
        outCtx.drawImage(person, Math.round(W * 0.015), H - ph, pw, ph);
        await writer.write(new VideoFrame(outCanvas, { timestamp }));
      } catch (err) {
        try {
          frame.close();
        } catch {}
        console.warn('recorte', err);
      }
    }
  })().catch(() => {});

  return {
    screen,
    cam,
    track: generator,
    stop() {
      running = false;
      screenReader.cancel().catch(() => {});
      camReader.cancel().catch(() => {});
      screenTrack.stop();
      camTrack.stop();
      generator.stop();
    },
  };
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
    const isCam = !!out.cam?.getTracks().includes(sender.track);
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      if (isCam) {
        p.encodings[0].maxBitrate = CAM_BITRATE;
        p.degradationPreference = 'balanced';
      } else {
        p.encodings[0].maxBitrate = screenStream?.preset?.bitrate || PRESETS.normal.bitrate;
        p.degradationPreference = screenStream?.isTab ? 'maintain-resolution' : 'balanced';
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
      tile.close.title = kind === 'cam' ? 'Desligar câmera' : 'Parar tela';
      tile.close.onclick = kind === 'cam' ? stopCam : stopScreen;
      localTiles.set(kind, tile);
    }
    tile.video.srcObject = stream;
  }
  const grid = $('#grid');
  const cam = localTiles.get('cam');
  const screen = localTiles.get('screen');
  if (cam) grid.prepend(cam.el);
  if (screen) grid.prepend(screen.el);
  updateEmpty();
  updateViewerCount();
}

function updateViewerCount() {
  const tile = localTiles.get('screen') || localTiles.get('cam');
  for (const t of localTiles.values()) if (t !== tile) t.info.textContent = '';
  if (!tile) return;
  const n = [...sending.values()].filter((pc) => pc.connectionState === 'connected').length;
  const who = n === 0 ? 'ninguém assistindo' : n === 1 ? '1 assistindo' : `${n} assistindo`;
  let sound = '';
  if (screenStream && tile === localTiles.get('screen')) {
    sound = screenStream.getAudioTracks().length
      ? ' · com som'
      : screenStream.isTab
        ? ' · sem som'
        : ' · sem som (só guias têm som)';
  }
  tile.info.textContent = `ao vivo · ${who}${sound}`;
}

// ---------- Assistir ----------

function watch(id) {
  closedByMe.delete(id);
  if (!receiving.has(id)) {
    const entry = { pc: null, tiles: new Map() };
    receiving.set(id, entry);
    ensureRemoteTile(id, entry, 'screen').status.textContent = 'Conectando…';
  }
  signal(id, { t: 'watch' });
  renderPeople();
}

function ensureRemoteTile(id, entry, kind) {
  let tile = entry.tiles.get(kind);
  if (tile) return tile;
  const name = peers.get(id)?.name || '…';
  tile = makeTile(kind === 'cam' ? `${name} · câmera` : name, false, kind);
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
  updateEmpty();
  return tile;
}

function stopWatching(id) {
  const entry = receiving.get(id);
  if (!entry) return;
  entry.pc?.close();
  for (const tile of entry.tiles.values()) tile.el.remove();
  receiving.delete(id);
  updateEmpty();
}

async function receiveOffer(from, sdp, streams) {
  if (closedByMe.has(from)) return;
  let entry = receiving.get(from);
  if (!entry) {
    entry = { pc: null, tiles: new Map() };
    receiving.set(from, entry);
  }
  entry.pc?.close();

  // Mostra uma janela pra cada coisa que a pessoa está mandando (tela, câmera).
  const kinds = new Set(streams ? Object.values(streams) : ['screen']);
  for (const [kind, tile] of entry.tiles) {
    if (!kinds.has(kind)) {
      tile.el.remove();
      entry.tiles.delete(kind);
    }
  }
  for (const kind of kinds) ensureRemoteTile(from, entry, kind);
  updateEmpty();

  const pc = new RTCPeerConnection({ iceServers });
  entry.pc = pc;

  pc.onicecandidate = (e) => e.candidate && signal(from, { t: 'ice', dir: 'v', c: e.candidate });
  pc.ontrack = (e) => {
    const stream = e.streams[0];
    if (!stream) return;
    const tile = ensureRemoteTile(from, entry, streams?.[stream.id] || 'screen');
    if (tile.video.srcObject !== stream) tile.video.srcObject = stream;
    playWithSound(tile);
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
  el.classList.toggle('cam', kind === 'cam');
  tile.name.textContent = name;

  // A janela pega o formato do vídeo (sem faixas pretas).
  const fit = () => {
    const { videoWidth: w, videoHeight: h } = tile.video;
    if (w && h) el.style.setProperty('--ar', (w / h).toFixed(4));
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
  if (isLive()) me.append(badge());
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

if (!room) showHome();
else showJoin();
