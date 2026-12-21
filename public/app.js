// Telão — parte do navegador.
// Quem transmite manda o vídeo direto pra cada amigo que está assistindo (WebRTC).
// Cada pessoa pode mandar a tela e a câmera. A câmera vai num quadrado separado
// ou recortada (sem o fundo) por cima da tela de alguém. Qualquer um pode arrastar
// e redimensionar as pessoas recortadas, e todo mundo vê a mesma posição.

const $ = (s) => document.querySelector(s);

const PRESETS = {
  leve: { w: 854, h: 480, fps: 30, bitrate: 1_200_000 },
  normal: { w: 1280, h: 720, fps: 30, bitrate: 2_500_000 },
  fluida: { w: 1280, h: 720, fps: 60, bitrate: 4_000_000 },
  alta: { w: 1920, h: 1080, fps: 30, bitrate: 5_000_000 },
  maxima: { w: 1920, h: 1080, fps: 60, bitrate: 8_000_000 },
};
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

  setupViewControls();

  $('#cam-mode').onchange = (e) => {
    camChoice = e.target.value;
    localStorage.setItem('telao-cam-modo', camChoice === 'separate' ? 'separate' : 'overlay');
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
  stateSent = '';
  renderPeople();
  updateViewerCount();
}

const isLive = () => !!(out.screen || out.cam || out.face);

// Conta pra sala o que eu estou mandando e onde está minha câmera recortada.
function sendState() {
  const state = { live: isLive(), screen: !!screenStream, face: myFace };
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
          stateSent = JSON.stringify({ live: isLive(), screen: !!screenStream, face: myFace });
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
      // Som do PC inteiro traria junto as vozes do Discord (eco).
      // Guia: som da guia. Janela: som só daquele programa (o jogo).
      systemAudio: 'exclude',
      windowAudio: 'window',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    if (err.name !== 'NotAllowedError') alert('Não deu pra começar a transmissão: ' + err.message);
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
  $('#stream-btn').textContent = 'Parar tela';
  $('#stream-btn').classList.add('stop');
  $('#quality').disabled = true;
  renderCamOptions();
  await refreshOutputs();
}

function stopScreen() {
  if (!screenStream) return;
  for (const t of screenStream.getTracks()) t.stop();
  screenStream = null;
  $('#stream-btn').textContent = 'Transmitir tela';
  $('#stream-btn').classList.remove('stop');
  $('#quality').disabled = false;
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
    if (err.name === 'NotAllowedError') alert('O navegador não deixou usar a câmera. Libere no cadeado ao lado do endereço do site.');
    else alert('Não deu pra ligar a câmera: ' + err.message);
    return;
  }
  const t = camStream.getVideoTracks()[0];
  t.contentHint = 'motion';
  t.onended = () => stopCam();
  $('#cam-btn').textContent = 'Desligar câmera';
  $('#cam-btn').classList.add('on');
  renderCamOptions(true);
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

// Opções de onde mostrar minha câmera: quadrado separado ou recortada na tela de alguém.
function renderCamOptions(pickDefault = false) {
  const sel = $('#cam-mode');
  const options = [['separate', 'Câmera em quadrado separado']];
  if (CAN_CUTOUT && myId) {
    if (screenStream) options.push(['on:' + myId, 'Câmera recortada na minha tela']);
    for (const p of peers.values()) {
      if (p.screen) options.push(['on:' + p.id, `Câmera recortada na tela de ${p.name}`]);
    }
  }
  sel.textContent = '';
  for (const [value, label] of options) sel.append(new Option(label, value));

  const values = options.map((o) => o[0]);
  let choice = camChoice;
  if (!values.includes(choice) || (pickDefault && choice === 'separate')) {
    choice = 'separate';
    if (localStorage.getItem('telao-cam-modo') !== 'separate') {
      choice = values.includes('on:' + myId) ? 'on:' + myId : values.find((v) => v.startsWith('on:')) || 'separate';
    }
  }
  sel.value = choice;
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
    const btn = $('#cam-btn');
    btn.textContent = 'Carregando recorte…';
    btn.disabled = true;
    try {
      facePack = await startFacePack(camStream);
    } catch (err) {
      console.error(err);
      alert('Não deu pra recortar o fundo da câmera. Ela vai aparecer num quadrado separado.\n\n' + err.message);
      camChoice = 'separate';
      $('#cam-mode').value = 'separate';
    } finally {
      btn.disabled = false;
      btn.textContent = camStream ? 'Desligar câmera' : 'Ligar câmera';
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
  const video = document.createElement('video');
  video.className = 'face-src';
  video.disablePictureInPicture = true;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.srcObject = stream;
  el.append(canvas, label, handle, video);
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
  if (owner === myId) stateSent = JSON.stringify({ live: isLive(), screen: !!screenStream, face: myFace });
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
      tile.close.title = kind === 'cam' ? 'Desligar câmera' : 'Parar tela';
      tile.close.onclick = kind === 'cam' ? stopCam : stopScreen;
      localTiles.set(kind, tile);
    }
    if (tile.video.srcObject !== stream) tile.video.srcObject = stream;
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
  faceStreams.delete(id);
  if (entry) {
    entry.pc?.close();
    for (const tile of entry.tiles.values()) tile.el.remove();
    receiving.delete(id);
  }
  renderFaces();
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
  updateEmpty();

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
  // Tela cheia leva junto as pessoas recortadas.
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (tile.box.requestFullscreen) tile.box.requestFullscreen();
    else tile.video.webkitEnterFullscreen?.();
  };
  tile.fs.onclick = fullscreen;
  tile.video.ondblclick = fullscreen;
  // Na tela grande, clicar numa janela pequena troca qual fica grande.
  el.addEventListener('click', (e) => {
    if (!$('#grid').classList.contains('spotlight') || el.classList.contains('main')) return;
    if (e.target.closest('button, input, .face')) return;
    pinned = el;
    updateEmpty();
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
    alert('Não deu pra abrir a janela flutuante: ' + err.message);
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

// ---------- Visualização ----------

let viewMode = localStorage.getItem('telao-vista') || 'grid'; // 'grid' ou 'spotlight'
let showMine = localStorage.getItem('telao-minha-previa') !== 'nao';
let pinned = null; // janela escolhida pra ficar grande

function setupViewControls() {
  for (const b of document.querySelectorAll('[data-view]')) {
    b.onclick = () => {
      viewMode = b.dataset.view;
      localStorage.setItem('telao-vista', viewMode);
      updateEmpty();
    };
  }
  const mine = $('#show-mine');
  mine.checked = showMine;
  mine.onchange = () => {
    showMine = mine.checked;
    localStorage.setItem('telao-minha-previa', showMine ? 'sim' : 'nao');
    updateEmpty();
  };
}

// Arruma as janelas conforme a visualização escolhida.
function updateEmpty() {
  const grid = $('#grid');
  for (const b of document.querySelectorAll('[data-view]')) b.classList.toggle('on', b.dataset.view === viewMode);
  grid.classList.toggle('hide-mine', !showMine);
  const visible = [...grid.children].filter((t) => showMine || !t.classList.contains('mine'));
  $('#empty').hidden = visible.length > 0;

  let main = null;
  if (viewMode === 'spotlight' && visible.length > 1) {
    const isRemote = (t) => !t.classList.contains('mine');
    main =
      (visible.includes(pinned) && pinned) ||
      visible.find((t) => isRemote(t) && !t.classList.contains('cam')) ||
      visible.find((t) => !t.classList.contains('cam')) ||
      visible.find(isRemote) ||
      visible[0];
  }
  grid.classList.toggle('spotlight', !!main);
  grid.style.gridTemplateRows = main ? `repeat(${visible.length - 1}, auto) 1fr` : '';
  for (const t of grid.children) t.classList.toggle('main', t === main);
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
