// Servidor do Salsicha Royale 3D: partida pública + salas privadas (solo e 4x4)
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const MAX = 8;        // jogadores por sala
// modos em time: quantos times e quantos em cada um
const TEAMS = { '4x4': { n: 2, size: 4 }, duo: { n: 4, size: 2 } };
const MIN_START = 2;  // mínimo para o dono iniciar (mude para 8 se quiser só sala cheia)

// ---------- presentes do ADM (emblemas, correio, moedas, ban) ----------
// A senha fica na variável de ambiente ADM_KEY (no Render: Environment). Nunca escreva a senha aqui.
const ADM_KEY = process.env.ADM_KEY || '';
const SESSION_DAYS = 30;
const EMBS = ['real', 'team', 'pro'];
const gifts = new Map(); // id -> { cmd, delivered }   (fica na memória; o jogo do ADM reenvia se precisar)
let fails = { t: 0, n: 0 };

const uidOk = v => typeof v === 'string' && /^\d{9}$/.test(v);
const qty = v => (Number.isFinite(v) && v > 0 ? Math.min(1000000, Math.floor(v)) : 0);
const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

function same(x, y) {
  const a = Buffer.from(String(x || '')), b = Buffer.from(String(y));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// a sessão do Dono é assinada com a senha: não dá para falsificar, e trocar a senha derruba todas
const sign = exp => crypto.createHmac('sha256', ADM_KEY).update('dono|' + exp).digest('hex');
const newToken = () => { const exp = Date.now() + SESSION_DAYS * 864e5; return exp + '.' + sign(exp); };
function tokenOk(t) {
  const [exp, mac] = String(t || '').split('.');
  return Number(exp) > Date.now() && same(mac, sign(Number(exp)));
}

function clean(c) {
  if (!c || !uidOk(c.uid) || !/^[a-z0-9]{6,24}$/.test(c.id)) return null;
  const o = { id: c.id, uid: c.uid, ts: Number.isFinite(c.ts) ? c.ts : Date.now() };
  if (EMBS.includes(c.emb)) { o.emb = c.emb; o.off = c.off ? 1 : 0; }
  if (qty(c.coin)) o.coin = qty(c.coin);
  if (qty(c.gem)) o.gem = qty(c.gem);
  if (c.ban === 0 || c.ban === 1) { o.ban = c.ban; o.reason = cut(c.reason, 60); }
  if (c.mail && typeof c.mail === 'object') {
    const m = c.mail, w = m.rw || {}, rw = {};
    if (qty(w.coin)) rw.coin = qty(w.coin);
    if (qty(w.gem)) rw.gem = qty(w.gem);
    if (EMBS.includes(w.emb)) rw.emb = w.emb;
    for (const k of ['frm', 'wsk']) if (cut(w[k], 24)) rw[k] = cut(w[k], 24);
    o.mail = { id: cut(m.id, 24).replace(/[^a-z0-9]/gi, ''), t: cut(m.t, 40).replace(/[<>&"]/g, ''),
      b: cut(m.b, 300).replace(/[<>&"]/g, ''), ts: o.ts, rw };
  }
  return o;
}

function answer(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Adm-Key, X-Adm-Token', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(data));
}

function body(req, res, fn) {
  let t = '';
  req.on('data', d => { t += d; if (t.length > 10000) req.destroy(); });
  req.on('end', () => { try { fn(JSON.parse(t || '{}')); } catch (e) { answer(res, 400, { ok: false, error: 'Pedido inválido.' }); } });
}

function api(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!['/adm/login', '/adm/check', '/adm/give', '/inbox', '/inbox/ack'].includes(url.pathname)) return false;
  if (req.method === 'OPTIONS') { answer(res, 200, {}); return true; }

  // o jogo de cada jogador pergunta se tem algo para ele
  if (url.pathname === '/inbox' && req.method === 'GET') {
    const uid = url.searchParams.get('uid');
    const cmds = [...gifts.values()].filter(g => !g.delivered && g.cmd.uid === uid).map(g => g.cmd).sort((a, b) => a.ts - b.ts);
    answer(res, 200, { ok: true, cmds });
    return true;
  }
  if (url.pathname === '/inbox/ack' && req.method === 'POST') {
    body(req, res, m => {
      for (const id of Array.isArray(m.ids) ? m.ids.slice(0, 100) : []) {
        const g = gifts.get(id);
        if (g && g.cmd.uid === m.uid) g.delivered = true;
      }
      answer(res, 200, { ok: true });
    });
    return true;
  }
  // ---------- conta do Dono ----------
  if (url.pathname.startsWith('/adm/') && ADM_KEY.length < 8) {
    answer(res, 503, { ok: false, error: 'Crie a variável ADM_KEY no servidor, com pelo menos 8 caracteres.' });
    return true;
  }
  if (url.pathname === '/adm/login' && req.method === 'POST') {
    if (Date.now() - fails.t > 60000) fails = { t: Date.now(), n: 0 };
    if (fails.n >= 10) { answer(res, 429, { ok: false, error: 'Muitas senhas erradas. Espere 1 minuto.' }); return true; }
    // a senha vem codificada para aceitar acentos
    let key = '';
    try { key = decodeURIComponent(req.headers['x-adm-key'] || ''); } catch (e) {}
    if (!same(key, ADM_KEY)) { fails.n++; answer(res, 401, { ok: false, error: 'Senha errada.' }); return true; }
    answer(res, 200, { ok: true, token: newToken() });
    return true;
  }
  if (url.pathname.startsWith('/adm/') && !tokenOk(req.headers['x-adm-token'])) {
    answer(res, 401, { ok: false, error: 'Sessão expirada. Entre de novo na conta de Dono.' });
    return true;
  }
  if (url.pathname === '/adm/check' && req.method === 'GET') { answer(res, 200, { ok: true }); return true; }
  if (url.pathname === '/adm/give' && req.method === 'POST') {
    body(req, res, m => {
      const c = clean(m);
      if (!c) return answer(res, 400, { ok: false, error: 'UID inválido.' });
      let g = gifts.get(c.id);
      if (!g) {
        // um comando novo do mesmo emblema substitui o que ainda não foi entregue
        if (c.emb) for (const [k, x] of gifts) if (!x.delivered && x.cmd.uid === c.uid && x.cmd.emb === c.emb && x.cmd.ts <= c.ts) gifts.delete(k);
        if (gifts.size >= 2000) gifts.delete(gifts.keys().next().value);
        gifts.set(c.id, g = { cmd: c, delivered: false });
      }
      answer(res, 200, { ok: true, delivered: g.delivered });
    });
    return true;
  }
  answer(res, 404, { ok: false });
  return true;
}

const web = http.createServer((req, res) => {
  if (api(req, res)) return;
  if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Salsicha Royale online'); }
  else { res.writeHead(404); res.end(); }
});
const io = new Server(web, { cors: { origin: '*' }, maxHttpBufferSize: 1e4 });
const rooms = new Map();
let seq = 0;

const text = (v, d) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 24) : d);
const num = v => (Number.isFinite(v) ? Math.max(-1000, Math.min(1000, v)) : 0);
const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };
const state = r => ({ combat: true, roomId: r.id, code: r.code, mode: r.mode, league: r.league, host: r.host,
  count: r.players.size, players: [...r.players.values()] });
const update = r => io.to(r.id).emit('roomUpdate', state(r));
const teamSize = (r, t) => [...r.players.values()].filter(p => p.team === t).length;

function newRoom(opts) {
  let code = null;
  if (opts.private) {
    do { code = 'ON-' + Math.floor(1000 + Math.random() * 9000); }
    while ([...rooms.values()].some(r => r.code === code));
  }
  const r = { id: 'r' + (++seq), code, private: !!opts.private, mode: opts.mode, league: !!opts.league,
    host: null, started: false, fought: false, over: false, players: new Map() };
  rooms.set(r.id, r);
  return r;
}

function enter(socket, r, data) {
  const t = TEAMS[r.mode] || { n: 2 };
  let team = 0;
  for (let i = 1; i < t.n; i++) if (teamSize(r, i) < teamSize(r, team)) team = i;
  const player = { id: socket.id, name: text(data.name, 'Jogador').slice(0, 12), skin: text(data.skin, 'Soldado'), team,
    uid: uidOk(data.uid) ? data.uid : '', emb: EMBS.includes(data.emb) ? data.emb : '' };
  r.players.set(socket.id, player);
  if (!r.host) r.host = socket.id;
  socket.data.room = r.id;
  socket.join(r.id);
  socket.to(r.id).emit('playerJoined', player);
}

function leave(socket) {
  const r = rooms.get(socket.data.room);
  socket.data.room = null;
  if (!r) return;
  socket.leave(r.id);
  r.players.delete(socket.id);
  io.to(r.id).emit('playerLeft', { id: socket.id });
  if (!r.players.size) return rooms.delete(r.id);
  if (r.host === socket.id) r.host = r.players.keys().next().value;
  update(r);
  checkEnd(r);
}

// depois do primeiro abate, quando sobra um jogador (ou um time) a partida acaba
function checkEnd(r) {
  if (!r.fought || r.over) return;
  const alive = [...r.players.values()].filter(p => !p.dead);
  const sides = TEAMS[r.mode] ? new Set(alive.map(p => p.team)).size : alive.length;
  if (sides > 1) return;
  r.over = true;
  io.to(r.id).emit('matchOver', { winners: alive.map(p => p.id) });
}

// só aceita imagem pequena e texto curto
function cape(c) {
  if (!c || typeof c !== 'object') return null;
  const img = typeof c.img === 'string' && c.img.length <= 7800 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(c.img) ? c.img : '';
  return { img, s: cut(c.s, 8).replace(/[<>&"]/g, ''), cor: /^#[0-9a-f]{6}$/i.test(c.cor) ? c.cor : '#eef1f8' };
}

// limite de mensagens por segundo de cada jogador
function limit(socket, key, max) {
  const now = Date.now(), b = socket.data[key];
  if (!b || now - b.t > 1000) { socket.data[key] = { t: now, n: 1 }; return true; }
  return ++b.n <= max;
}

io.on('connection', socket => {
  const auth = socket.handshake.auth || {};

  // botão JOGAR: entra direto numa sala pública
  if (auth.mode !== 'room') {
    const r = [...rooms.values()].find(q => !q.private && !q.fought && q.players.size < MAX) || newRoom({ mode: 'solo' });
    enter(socket, r, {});
    socket.emit('matchFound', Object.assign(state(r), { playerId: socket.id }));
    update(r);
  }

  socket.on('createRoom', (data, ack) => {
    data = data || {};
    leave(socket);
    const r = newRoom({ private: true, mode: Object.keys(TEAMS).includes(data.mode) ? data.mode : 'solo', league: data.league });
    enter(socket, r, data);
    reply(ack, { ok: true, room: state(r) });
  });

  socket.on('joinRoom', (data, ack) => {
    data = data || {};
    const r = [...rooms.values()].find(q => q.private && q.code === data.code);
    if (!r) return reply(ack, { ok: false, error: 'Sala não encontrada.' });
    if (r.started) return reply(ack, { ok: false, error: 'A partida já começou.' });
    if (r.players.size >= MAX) return reply(ack, { ok: false, error: 'Sala cheia.' });
    // ATENÇÃO: o servidor ainda não tem contas, então confia no que o jogo informa sobre o emblema
    if (r.league && !data.pro) return reply(ack, { ok: false, error: 'Só quem tem o emblema Pro Player pode entrar.' });
    leave(socket);
    enter(socket, r, data);
    reply(ack, { ok: true, room: state(r) });
    update(r);
  });

  socket.on('changeTeam', (data, ack) => {
    const r = rooms.get(socket.data.room), t = data && data.team;
    const m = r && (TEAMS[r.mode] || TEAMS['4x4']);
    if (!r || r.started || !Number.isInteger(t) || t < 0 || t >= m.n) return reply(ack, { ok: false, error: 'Não dá para trocar agora.' });
    const p = r.players.get(socket.id);
    if (p.team !== t && teamSize(r, t) >= m.size) return reply(ack, { ok: false, error: 'Time cheio.' });
    p.team = t;
    reply(ack, { ok: true });
    update(r);
  });

  socket.on('kickPlayer', (data, ack) => {
    const r = rooms.get(socket.data.room);
    if (!r || !r.private || r.host !== socket.id) return reply(ack, { ok: false, error: 'Só o dono pode expulsar.' });
    const target = data && r.players.has(data.id) && io.sockets.sockets.get(data.id);
    if (!target || target.id === socket.id) return reply(ack, { ok: false, error: 'Jogador não encontrado.' });
    target.emit('kicked');
    leave(target);
    reply(ack, { ok: true });
  });

  // o dono troca dois jogadores de time (com a sala cheia é o único jeito de juntar uma dupla)
  socket.on('swapPlayers', (data, ack) => {
    const r = rooms.get(socket.data.room);
    if (!r || !r.private || r.started || r.host !== socket.id) return reply(ack, { ok: false, error: 'Só o dono pode trocar.' });
    const a = data && r.players.get(data.a), b = data && r.players.get(data.b);
    if (!a || !b) return reply(ack, { ok: false, error: 'Jogador não encontrado.' });
    [a.team, b.team] = [b.team, a.team];
    reply(ack, { ok: true });
    update(r);
  });

  socket.on('startMatch', (data, ack) => {
    const r = rooms.get(socket.data.room);
    if (!r || !r.private || r.host !== socket.id || r.started) return reply(ack, { ok: false, error: 'Só o dono pode iniciar.' });
    if (r.players.size < MIN_START) return reply(ack, { ok: false, error: 'Faltam jogadores.' });
    if (TEAMS[r.mode] && new Set([...r.players.values()].map(p => p.team)).size < 2)
      return reply(ack, { ok: false, error: 'Precisa de jogadores em pelo menos dois times.' });
    r.started = true;
    reply(ack, { ok: true });
    io.to(r.id).emit('matchFound', state(r));
  });

  socket.on('playerMove', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m) return;
    const p = r.players.get(socket.id), now = Date.now();
    if (!p || now - (socket.data.last || 0) < 30) return;
    socket.data.last = now;
    Object.assign(p, { x: num(m.x), y: num(m.y), z: num(m.z), yaw: num(m.yaw),
      name: text(m.name, p.name).slice(0, 12), skin: text(m.skin, p.skin),
      w: Number.isInteger(m.w) && m.w >= -1 && m.w < 64 ? m.w : -1, emb: EMBS.includes(m.emb) ? m.emb : '' });
    socket.to(r.id).volatile.emit('playerMoved', p);
  });

  // ---------- combate ----------
  // quem atirou avisa o acerto; o servidor confere e entrega para quem foi atingido
  socket.on('hit', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || r.over || (r.private && !r.started) || !limit(socket, 'hits', 60)) return;
    const p = r.players.get(socket.id), t = r.players.get(m.id);
    if (!p || !t || p === t || t.dead) return;
    if (TEAMS[r.mode] && p.team === t.team) return;
    const d = Number(m.d);
    if (!(d > 0)) return;
    t.lastBy = p.id;
    t.lastAt = Date.now();
    io.to(t.id).emit('hit', { by: p.id, d: Math.min(500, d) });
  });

  // só para os outros verem e ouvirem o tiro
  socket.on('shot', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !limit(socket, 'shots', 15)) return;
    socket.to(r.id).volatile.emit('shot', { id: socket.id, w: Number.isInteger(m.w) ? m.w : 0,
      a: [0, 1, 2].map(i => num(m.a && m.a[i])), b: [0, 1, 2].map(i => num(m.b && m.b[i])) });
  });

  socket.on('playerDied', () => {
    const r = rooms.get(socket.data.room);
    if (!r) return;
    const p = r.players.get(socket.id);
    if (!p || p.dead) return;
    p.dead = true;
    r.fought = true;
    const k = p.lastBy && Date.now() - p.lastAt < 20000 ? r.players.get(p.lastBy) : null;
    io.to(r.id).emit('playerKilled', { id: p.id, name: p.name, by: k ? k.id : null, byName: k ? k.name : null });
    checkEnd(r);
  });

  // capa com a logo da equipe: guarda a de cada jogador e mostra para a sala
  socket.on('capa', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !limit(socket, 'capas', 3)) return;
    const c = cape(m && m.c);
    socket.data.capa = c;
    socket.to(r.id).emit('capa', { id: socket.id, c });
    for (const id of r.players.keys()) {
      const other = id !== socket.id && io.sockets.sockets.get(id);
      if (other && other.data.capa) socket.emit('capa', { id, c: other.data.capa });
    }
  });

  socket.on('leaveRoom', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

web.listen(process.env.PORT || 3000, () => console.log('Servidor no ar'));
