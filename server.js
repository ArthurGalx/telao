// Telão — servidor pequeno: entrega o site e conecta as pessoas da sala.
// O vídeo NÃO passa por aqui: vai direto de um navegador pro outro (WebRTC).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MAX_PER_ROOM = 20;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.tflite': 'application/octet-stream',
};

// Servidores que ajudam os navegadores a se acharem na internet.
// Para amigos com rede "chata", configure um TURN pelas variáveis abaixo.
function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  return list;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/config') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ iceServers: iceServers() }));
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }

  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC + path.sep)) {
    res.writeHead(404);
    return res.end();
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Não encontrado');
    }
    const headers = { 'content-type': TYPES[path.extname(full)] || 'application/octet-stream' };
    // A biblioteca de recorte é grande e não muda: o navegador pode guardar.
    if (file.startsWith('/vendor/') || file.startsWith('/models/')) headers['cache-control'] = 'public, max-age=604800';
    res.writeHead(200, headers);
    res.end(data);
  });
});

// ---- Salas ----
const rooms = new Map(); // nome da sala -> Map(id -> pessoa)

const info = (p) => ({ id: p.id, name: p.name, live: p.live, screen: p.screen, face: p.face, cut: p.cut });
const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
function broadcast(peers, msg, exceptId) {
  for (const p of peers.values()) if (p.id !== exceptId) send(p.ws, msg);
}
const num = (v, lo, hi) => {
  v = Number(v);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null;
};
// Onde a câmera recortada de alguém aparece: em qual tela, posição e tamanho (0 a 1).
function cleanFace(f) {
  if (!f || typeof f !== 'object' || !f.target) return null;
  const x = num(f.x, -1, 1);
  const y = num(f.y, -1, 1);
  const h = num(f.h, 0.05, 1.5);
  if (x === null || y === null || h === null) return null;
  return { target: String(f.target).slice(0, 16), x, y, h };
}
const cleanRoom = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  let me = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (!me) {
      if (msg.type !== 'join') return;
      const room = cleanRoom(msg.room);
      if (!room) return ws.close();
      if (!rooms.has(room)) rooms.set(room, new Map());
      const peers = rooms.get(room);
      if (peers.size >= MAX_PER_ROOM) {
        send(ws, { type: 'error', message: 'A sala está cheia.' });
        return ws.close();
      }
      const name = String(msg.name || '').trim().slice(0, 24) || 'Anônimo';
      me = { id: crypto.randomUUID().slice(0, 8), name, room, live: false, screen: false, face: null, cut: false, ws };
      send(ws, { type: 'welcome', id: me.id, peers: [...peers.values()].map(info) });
      broadcast(peers, { type: 'peer-joined', peer: info(me) });
      peers.set(me.id, me);
      return;
    }

    const peers = rooms.get(me.room);
    if (!peers) return;
    if (msg.type === 'state') {
      me.live = !!msg.live;
      me.screen = !!msg.screen;
      me.cut = !!msg.cut;
      me.face = cleanFace(msg.face);
      broadcast(peers, { type: 'peer-updated', peer: info(me) }, me.id);
    } else if (msg.type === 'face') {
      // Qualquer um da sala pode mover ou redimensionar a câmera recortada de alguém.
      const owner = peers.get(String(msg.owner));
      if (!owner?.face) return;
      const face = cleanFace({ ...owner.face, x: msg.x, y: msg.y, h: msg.h });
      if (!face) return;
      owner.face = face;
      broadcast(peers, { type: 'peer-updated', peer: info(owner) }, me.id);
    } else if (msg.type === 'signal') {
      const target = peers.get(String(msg.to));
      if (target) send(target.ws, { type: 'signal', from: me.id, data: msg.data });
    }
  });

  ws.on('close', () => {
    if (!me) return;
    const peers = rooms.get(me.room);
    if (!peers) return;
    peers.delete(me.id);
    if (peers.size === 0) rooms.delete(me.room);
    else broadcast(peers, { type: 'peer-left', id: me.id });
  });
});

// Mantém as conexões vivas e derruba as que morreram.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Telão rodando em http://localhost:${PORT}`));
