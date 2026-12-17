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
// o emblema de Dono só aparece nas salas para quem mostra a sessão de Dono válida (o painel ADM)
const EMB_SALA = [...EMBS, 'dono'];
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
  if (c.passe) o.passe = 1;
  if (cut(c.by, 24)) o.by = cut(c.by, 24).replace(/[<>&"]/g, '');
  if (c.ban === 0 || c.ban === 1) { o.ban = c.ban; o.reason = cut(c.reason, 60); }
  if (c.trof && typeof c.trof === 'object' && cut(c.trof.n, 32)) {
    o.trof = { n: cut(c.trof.n, 32).replace(/[<>&"]/g, ''), p: [1, 2, 3].includes(c.trof.p) ? c.trof.p : 1, y: cut(c.trof.y, 12).replace(/[<>&"]/g, '') };
    if (c.trof.rm) o.trof.rm = 1;
  }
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


// ---------- painel dos verificados (live) ----------
// O Dono gera um código para o UID de cada streamer. O código é calculado com a senha do Dono (ADM_KEY),
// então não dá para inventar nem adivinhar. Quem sabe o código pode dar diamantes e o Passe, dentro dos limites abaixo.
// Os contadores ficam na memória: se o servidor reiniciar, os limites do dia e a lista de bloqueados zeram.
const LIVE_LIM = { gemEnvio: 50, gemDia: 300, gemAlvoDia: 100, passesDia: 3, codigosDia: 2 };
// verificados criados por outro verificado (e não pelo Dono) têm limites menores e não geram códigos
const LIVE_LIM_FILHO = { gemEnvio: 25, gemDia: 100, gemAlvoDia: 50, passesDia: 1, codigosDia: 0 };
const LIVE = { bloq: new Set(), nomes: new Map(), uso: new Map(), passou: new Set(), falhas: new Map(), log: [], por: new Map(), cod: new Map() };
const limFor = uid => (LIVE.por.has(uid) ? LIVE_LIM_FILHO : LIVE_LIM);
const liveCode = uid => crypto.createHmac('sha256', ADM_KEY).update('live|' + uid).digest('hex').slice(0, 12).toUpperCase();
const hojeBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
function liveUso(uid) {
  let u = LIVE.uso.get(uid);
  if (!u || u.d !== hojeBR()) { u = { d: hojeBR(), gem: 0, passes: 0, alvo: {} }; LIVE.uso.set(uid, u); }
  return u;
}
const liveResta = uid => { const u = liveUso(uid), L = limFor(uid); return { gem: Math.max(0, L.gemDia - u.gem), passes: Math.max(0, L.passesDia - u.passes), codigos: Math.max(0, L.codigosDia - ((LIVE.cod.get(uid) || {}).d === hojeBR() ? LIVE.cod.get(uid).n : 0)) }; };
function liveAuth(m, res) {
  if (!uidOk(m.uid) || typeof m.code !== 'string') { answer(res, 400, { ok: false, error: 'Pedido inválido.' }); return false; }
  let f = LIVE.falhas.get(m.uid);
  if (!f || Date.now() - f.t > 60000) { f = { t: Date.now(), n: 0 }; LIVE.falhas.set(m.uid, f); }
  if (f.n >= 8) { answer(res, 429, { ok: false, error: 'Muitas tentativas. Espere 1 minuto.' }); return false; }
  if (LIVE.bloq.has(m.uid) || !same(m.code.trim().toUpperCase(), liveCode(m.uid))) {
    f.n++; answer(res, 401, { ok: false, error: 'Código inválido ou acesso removido.' }); return false;
  }
  return true;
}

// ---------- Dupla Dinâmica: correio entre dois jogadores ----------
// O servidor só leva mensagens de um UID para o outro. Cada jogador guarda a sua parte da parceria no próprio jogo.
// Para ninguém falar "em nome" de outro UID, o primeiro aparelho que usa um UID registra um segredo; depois disso só ele pode enviar por esse UID.
// Tudo fica na memória: se o servidor reiniciar, mensagens ainda não lidas somem e os segredos são registrados de novo.
const DUP = { sec: new Map(), box: new Map(), taxa: new Map(), pedidos: new Map() };
const DUP_KINDS = ['pedido', 'aceita', 'recusa', 'desfaz', 'presente', 'ponto', 'convite', 'cok', 'cno', 'csai', 'look', 'roster', 'sala'];
// mensagens que só valem na última versão: a nova troca a antiga do mesmo remetente
const DUP_SUBST = ['look', 'roster', 'sala', 'convite'];
// presença: quem está no lobby agora (some em 75 s sem aviso)
const PRES = new Map();
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
function dupAuth(m, res) {
  if (!uidOk(m.uid) || typeof m.sec !== 'string' || m.sec.length < 16 || m.sec.length > 64) { answer(res, 400, { ok: false, error: 'Pedido inválido.' }); return false; }
  const h = sha(m.sec), atual = DUP.sec.get(m.uid);
  if (!atual) { if (DUP.sec.size >= 50000) DUP.sec.delete(DUP.sec.keys().next().value); DUP.sec.set(m.uid, h); return true; }
  if (atual !== h) { answer(res, 401, { ok: false, error: 'Este UID já está em uso por outro aparelho.' }); return false; }
  return true;
}
function dupLimpa() {
  const agora = Date.now();
  for (const [uid, L] of DUP.box) { const n = L.filter(x => agora - x.t < 7 * 86400e3); if (n.length) DUP.box.set(uid, n); else DUP.box.delete(uid); }
}
setInterval(dupLimpa, 3600e3).unref();

// ---------- guildas ----------
// Ficam na memória (e num arquivo guildas.json, quando o disco do servidor permite). Se o servidor reiniciar sem disco, somem.
const GLD = { g: new Map(), u: new Map(), taxa: new Map(), n: 1 };
const GLD_FILE = process.env.GUILDAS_FILE || require('path').join(__dirname, 'guildas.json');
const G_ROLE = { l: 'Líder', v: 'Vice', m: 'Membro' };
const G_MIS = [{ id: 'k', t: 'Abates da guilda', m: 150, x: 400 }, { id: 'g', t: 'Partidas jogadas', m: 40, x: 300 }, { id: 'w', t: 'Vitórias', m: 10, x: 500 }];
const gNome = (v, n) => cut(String(v || ''), n * 2).replace(/[^\p{L}\p{N} _\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, n);
const gSemana = () => { const d = new Date(Date.now() - 3 * 3600e3), t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * 86400e3).toISOString().slice(0, 10); };
const gLvl = xp => Math.min(30, 1 + Math.floor(Math.sqrt(Math.max(0, xp) / 120)));
const gCap = l => Math.min(40, 10 + 2 * l);
function gSync(g) {
  const s = gSemana();
  if (g.wk !== s) { g.wk = s; g.p = { k: 0, g: 0, w: 0 }; g.done = {}; }
}
function gAddXp(g, n) { g.xp += n; }
function gMis(g) {
  gSync(g);
  for (const q of G_MIS) if (!g.done[q.id] && g.p[q.id] >= q.m) { g.done[q.id] = 1; gAddXp(g, q.x); gMsg(g, null, '🏆 Missão cumprida: ' + q.t + ' (+' + q.x + ' XP)', 1); }
}
function gMsg(g, uid, txt, sys) {
  const m = g.mem.get(uid);
  g.chat.push({ i: GLD.n++, u: uid || '', n: sys ? '' : (m ? m.nm : '?'), r: m ? m.r : '', t: Date.now(), x: txt, s: sys ? 1 : 0 });
  if (g.chat.length > 80) g.chat.shift();
}
function gView(g, uid) {
  gSync(g);
  const me = g.mem.get(uid), lv = gLvl(g.xp), pod = me && (me.r === 'l' || me.r === 'v');
  return { id: g.id, nm: g.nm, tag: g.tag, emb: g.emb, desc: g.desc, open: g.open ? 1 : 0, lvl: lv, xp: g.xp, xpA: 120 * (lv - 1) * (lv - 1), xpP: lv >= 30 ? null : 120 * lv * lv,
    cap: gCap(lv), n: g.mem.size, role: me ? me.r : '', wk: g.wk,
    mem: [...g.mem].map(([u, m]) => ({ u, nm: m.nm, r: m.r, xp: m.xp, k: m.k, g: m.g })).sort((a, b) => 'lvm'.indexOf(a.r) - 'lvm'.indexOf(b.r) || b.xp - a.xp),
    req: pod ? g.req.map(q => ({ u: q.u, nm: q.nm })) : [],
    mis: G_MIS.map(q => ({ id: q.id, t: q.t, p: Math.min(q.m, g.p[q.id] || 0), m: q.m, x: q.x, ok: g.done[q.id] ? 1 : 0 })) };
}
const gPub = g => ({ id: g.id, nm: g.nm, tag: g.tag, emb: g.emb, lvl: gLvl(g.xp), n: g.mem.size, cap: gCap(gLvl(g.xp)), open: g.open ? 1 : 0, desc: g.desc });
function gSalva() {
  try {
    const o = { n: GLD.n, g: [...GLD.g.values()].map(g => Object.assign({}, g, { mem: [...g.mem] })) };
    require('fs').writeFileSync(GLD_FILE, JSON.stringify(o));
  } catch (e) { /* sem disco: tudo bem */ }
}
function gCarrega() {
  try {
    const o = JSON.parse(require('fs').readFileSync(GLD_FILE, 'utf8'));
    GLD.n = o.n || 1;
    for (const g of o.g || []) { g.mem = new Map(g.mem); GLD.g.set(g.id, g); for (const u of g.mem.keys()) GLD.u.set(u, g.id); }
  } catch (e) { /* primeira vez */ }
}
gCarrega();
setInterval(gSalva, 60000).unref();
function guildaRota(op, m, res) {
  const er = (t, c) => answer(res, c || 400, { ok: false, error: t }), ok = o => answer(res, 200, Object.assign({ ok: true }, o));
  const uid = m.uid, nick = gNome(m.nick, 12) || 'Jogador';
  const gid = GLD.u.get(uid), g = gid && GLD.g.get(gid), eu = g && g.mem.get(uid);
  if (gid && !g) GLD.u.delete(uid);
  if (eu && m.nick) eu.nm = nick;
  const t = GLD.taxa.get(uid) || { t: Date.now(), n: 0 };
  if (Date.now() - t.t > 10000) { t.t = Date.now(); t.n = 0; }
  if (++t.n > 25) { GLD.taxa.set(uid, t); return er('Calma! Muitos pedidos.', 429); }
  GLD.taxa.set(uid, t);
  if (GLD.taxa.size > 30000) GLD.taxa.delete(GLD.taxa.keys().next().value);
  const sair = (g2, u2, txt) => {
    g2.mem.delete(u2); GLD.u.delete(u2);
    if (!g2.mem.size) { GLD.g.delete(g2.id); return; }
    if (!g2.mem.has(g2.lid)) {
      const prox = [...g2.mem].sort((a, b) => ('vm'.indexOf(a[1].r) - 'vm'.indexOf(b[1].r)) || a[1].j - b[1].j)[0];
      g2.lid = prox[0]; prox[1].r = 'l'; gMsg(g2, null, '👑 ' + prox[1].nm + ' agora é o líder', 1);
    }
    if (txt) gMsg(g2, null, txt, 1);
  };
  switch (op) {
    case 'me': return ok({ g: g ? gView(g, uid) : null, msgs: g ? g.chat.slice(-50) : [], seq: GLD.n });
    case 'rank': return ok({ top: [...GLD.g.values()].sort((a, b) => b.xp - a.xp).slice(0, 20).map(x => Object.assign(gPub(x), { xp: x.xp })), meu: g ? g.id : null });
    case 'buscar': {
      const q = gNome(m.q, 20).toLowerCase();
      const L = [...GLD.g.values()].filter(x => !q || x.nm.toLowerCase().includes(q) || x.tag.toLowerCase() === q).sort((a, b) => b.xp - a.xp).slice(0, 20).map(gPub);
      return ok({ list: L });
    }
    case 'criar': {
      if (g) return er('Você já está numa guilda.');
      const nm = gNome(m.nm, 18), tag = gNome(m.tag, 4).replace(/ /g, '').toUpperCase();
      if (nm.length < 3) return er('O nome precisa ter pelo menos 3 letras.');
      if (tag.length < 2) return er('A tag precisa ter de 2 a 4 letras ou números.');
      for (const x of GLD.g.values()) { if (x.nm.toLowerCase() === nm.toLowerCase()) return er('Já existe uma guilda com esse nome.'); if (x.tag === tag) return er('Essa tag já está em uso.'); }
      if (GLD.g.size >= 5000) return er('Servidor cheio de guildas.');
      const id = crypto.randomBytes(5).toString('hex');
      const n = { id, nm, tag, emb: Math.max(0, Math.min(9, Math.floor(+m.emb || 0))), desc: gNome(m.desc, 80), open: m.open ? 1 : 0, lid: uid, xp: 0, wk: '', p: {}, done: {}, req: [], chat: [], mem: new Map([[uid, { nm: nick, r: 'l', xp: 0, k: 0, g: 0, j: Date.now() }]]) };
      gSync(n); GLD.g.set(id, n); GLD.u.set(uid, id); gMsg(n, null, '🛡️ Guilda criada por ' + nick, 1);
      return ok({ g: gView(n, uid), msgs: n.chat.slice(-50) });
    }
    case 'entrar': {
      if (g) return er('Você já está numa guilda.');
      const x = GLD.g.get(String(m.id));
      if (!x) return er('Guilda não encontrada.', 404);
      if (x.mem.size >= gCap(gLvl(x.xp))) return er('Essa guilda está cheia.');
      if (x.open) { x.mem.set(uid, { nm: nick, r: 'm', xp: 0, k: 0, g: 0, j: Date.now() }); GLD.u.set(uid, x.id); gMsg(x, null, '👋 ' + nick + ' entrou na guilda', 1); return ok({ g: gView(x, uid), msgs: x.chat.slice(-50), entrou: 1 }); }
      if (!x.req.some(q => q.u === uid)) { if (x.req.length >= 30) return er('Essa guilda já tem muitos pedidos.'); x.req.push({ u: uid, nm: nick, t: Date.now() }); }
      return ok({ pedido: 1 });
    }
    case 'resp': {
      if (!eu || eu.r === 'm') return er('Só líder e vice fazem isso.', 403);
      const i = g.req.findIndex(q => q.u === String(m.u2));
      if (i < 0) return er('Pedido não encontrado.');
      const q = g.req.splice(i, 1)[0];
      if (m.aceitar) {
        if (GLD.u.has(q.u)) return er('Esse jogador já entrou em outra guilda.');
        if (g.mem.size >= gCap(gLvl(g.xp))) { g.req.splice(i, 0, q); return er('A guilda está cheia.'); }
        g.mem.set(q.u, { nm: q.nm, r: 'm', xp: 0, k: 0, g: 0, j: Date.now() }); GLD.u.set(q.u, g.id); gMsg(g, null, '👋 ' + q.nm + ' entrou na guilda', 1);
      }
      return ok({ g: gView(g, uid) });
    }
    case 'sair': {
      if (!g) return er('Você não está numa guilda.');
      sair(g, uid, '🚪 ' + nick + ' saiu da guilda');
      return ok({ g: null });
    }
    case 'expulsar': {
      const al = g && g.mem.get(String(m.u2));
      if (!eu || eu.r === 'm' || !al || al.r === 'l' || String(m.u2) === uid) return er('Não é possível expulsar esse membro.', 403);
      if (eu.r === 'v' && al.r !== 'm') return er('Vice só expulsa membros.', 403);
      sair(g, String(m.u2), '⛔ ' + al.nm + ' foi removido da guilda');
      return ok({ g: gView(g, uid) });
    }
    case 'cargo': {
      const al = g && g.mem.get(String(m.u2));
      if (!eu || eu.r !== 'l' || !al || al.r === 'l' || !['v', 'm'].includes(m.r)) return er('Só o líder muda cargos.', 403);
      if (m.r === 'v' && al.r !== 'v' && [...g.mem.values()].filter(q => q.r === 'v').length >= 3) return er('A guilda pode ter até 3 vices.');
      al.r = m.r; gMsg(g, null, (m.r === 'v' ? '⭐ ' + al.nm + ' agora é vice' : '🔽 ' + al.nm + ' voltou a membro'), 1);
      return ok({ g: gView(g, uid) });
    }
    case 'lider': {
      const al = g && g.mem.get(String(m.u2));
      if (!eu || eu.r !== 'l' || !al || String(m.u2) === uid) return er('Só o líder passa a liderança.', 403);
      eu.r = 'v'; al.r = 'l'; g.lid = String(m.u2); gMsg(g, null, '👑 ' + al.nm + ' agora é o líder', 1);
      return ok({ g: gView(g, uid) });
    }
    case 'editar': {
      if (!eu || eu.r !== 'l') return er('Só o líder edita a guilda.', 403);
      g.desc = gNome(m.desc, 80); g.open = m.open ? 1 : 0; g.emb = Math.max(0, Math.min(9, Math.floor(+m.emb || 0)));
      return ok({ g: gView(g, uid) });
    }
    case 'dissolver': {
      if (!eu || eu.r !== 'l') return er('Só o líder desfaz a guilda.', 403);
      for (const u of g.mem.keys()) GLD.u.delete(u);
      GLD.g.delete(g.id);
      return ok({ g: null });
    }
    case 'msg': {
      if (!g) return er('Você não está numa guilda.');
      const x = cut(String(m.txt || ''), 120).replace(/[<>]/g, '').trim();
      if (!x) return er('Mensagem vazia.');
      if (Date.now() - (eu.lm || 0) < 900) return er('Calma! Mande mais devagar.', 429);
      eu.lm = Date.now(); gMsg(g, uid, x, 0);
      return ok({ msgs: g.chat.filter(c => c.i > (+m.since || 0)).slice(-50), seq: GLD.n });
    }
    case 'chat': {
      if (!g) return ok({ msgs: [], seq: GLD.n });
      return ok({ msgs: g.chat.filter(c => c.i > (+m.since || 0)).slice(-50), seq: GLD.n, g: gView(g, uid) });
    }
    case 'rep': {
      // o aparelho informa o resultado da partida; o servidor limita e não deixa passar de valores razoáveis
      if (!eu) return ok({});
      if (Date.now() - (eu.rp || 0) < 20000) return ok({});
      eu.rp = Date.now();
      const k = Math.max(0, Math.min(40, Math.floor(+m.k || 0))), w = m.w ? 1 : 0, xp = 10 + k * 5 + w * 30;
      eu.xp += xp; eu.k += k; eu.g += 1; gSync(g); g.p.k += k; g.p.g += 1; g.p.w += w; gAddXp(g, xp); gMis(g);
      return ok({ xp, g: gView(g, uid) });
    }
    default: return er('Pedido inválido.', 404);
  }
}

// ---------- ranking de abates ----------
// Cada aparelho informa os seus totais (online e contra bots). O servidor nunca deixa o total diminuir e limita
// quanto ele pode subir por vez e por hora. Fica na memória: se o servidor reiniciar, cada jogador reenvia o seu total.
const RANK = new Map();
const RANK_LIM = { inicial: 20000, porEnvio: 120, porHora: 400 };
function rankTop(m, uid) {
  const val = r => (m === 'online' ? r.ko : m === 'bots' ? r.kb : r.ko + r.kb);
  const L = [...RANK.entries()].map(([u, r]) => ({ uid: u, nm: r.nm, k: val(r) })).filter(x => x.k > 0).sort((a, b) => b.k - a.k || (a.uid < b.uid ? -1 : 1));
  const i = L.findIndex(x => x.uid === uid);
  return { top: L.slice(0, 50).map((x, n) => ({ pos: n + 1, uid: x.uid, nm: x.nm, k: x.k })), total: L.length, me: i >= 0 ? { pos: i + 1, k: L[i].k } : null };
}

// ---------- perfil por ID: guarda o perfil que cada jogo publica ----------
// Fica em perfis.json (PERFIS_FILE). No Render grátis o disco some a cada deploy, mas cada jogo
// republica o próprio perfil ao abrir, então a lista se recompõe sozinha.
const PERFIS = new Map();
const PERFIS_MAX = 20000;
const PERFIS_FILE = process.env.PERFIS_FILE || require('path').join(__dirname, 'perfis.json');
try {
  const o = JSON.parse(require('fs').readFileSync(PERFIS_FILE, 'utf8'));
  for (const k of Object.keys(o)) if (uidOk(k) && o[k] && o[k].snap) PERFIS.set(k, o[k]);
} catch (e) {}
let perfT = null;
function perfSalva() {
  if (perfT) return;
  perfT = setTimeout(() => {
    perfT = null;
    try { const o = {}; PERFIS.forEach((v, k) => { o[k] = v; }); require('fs').writeFile(PERFIS_FILE, JSON.stringify(o), () => {}); } catch (e) {}
  }, 4000);
}
function perfLimpa(uid, s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  let t; try { t = JSON.stringify(s); } catch (e) { return null; }
  if (!t || t.length > 150000) return null;
  const o = JSON.parse(t);
  o.uid = uid;
  o.nm = typeof o.nm === 'string' ? o.nm.replace(/[<>&"]/g, '').slice(0, 24) : 'Jogador';
  delete o.bot;
  if (o.emb !== undefined && !EMBS.includes(o.emb)) o.emb = '';
  if (Array.isArray(o.embs)) o.embs = o.embs.filter(e => EMBS.includes(e));
  return o;
}
const perfTaxa = new Map();
function perfLimite(ip, max) {
  const n = Date.now(), q = perfTaxa.get(ip);
  if (!q || n - q.t > 60000) { perfTaxa.set(ip, { n: 1, t: n }); return true; }
  return ++q.n <= max;
}
setInterval(() => { const n = Date.now(); perfTaxa.forEach((q, k) => { if (n - q.t > 120000) perfTaxa.delete(k); }); }, 60000).unref();
const ipDe = req => String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();

function api(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!['/adm/login', '/adm/check', '/adm/give', '/adm/live/code', '/adm/live/revoke', '/adm/live/log', '/live/status', '/live/give', '/live/code', '/dupla/send', '/dupla/box', '/pres/ping', '/pres/get', '/rank/report', '/rank/top', '/inbox', '/inbox/ack', '/profile', '/profile/save'].includes(url.pathname) && !url.pathname.startsWith('/guilda/')) return false;
  if (req.method === 'OPTIONS') { answer(res, 200, {}); return true; }

  // ---------- perfil por ID (ver o perfil de qualquer jogador sem entrar na sala) ----------
  if (url.pathname === '/profile' && req.method === 'GET') {
    const ip = ipDe(req);
    if (!perfLimite(ip, 90)) { answer(res, 429, { ok: false, error: 'Calma, muitos pedidos.' }); return true; }
    const uid = url.searchParams.get('uid') || '';
    if (!uidOk(uid)) { answer(res, 400, { ok: false, error: 'UID inválido.' }); return true; }
    const p = PERFIS.get(uid);
    if (!p) { answer(res, 404, { ok: false, error: 'Perfil não encontrado.' }); return true; }
    answer(res, 200, { ok: true, profile: p.snap, t: p.t });
    return true;
  }
  if (url.pathname === '/profile/save' && req.method === 'POST') {
    const ip = ipDe(req);
    if (!perfLimite(ip, 30)) { answer(res, 429, { ok: false, error: 'Calma, muitos pedidos.' }); return true; }
    let t = '', grande = false;
    req.on('data', d => { t += d; if (t.length > 200000) { grande = true; req.destroy(); } });
    req.on('end', () => {
      if (grande) return;
      let m; try { m = JSON.parse(t || '{}'); } catch (e) { return answer(res, 400, { ok: false, error: 'Pedido inválido.' }); }
      if (!m || !uidOk(m.uid)) return answer(res, 400, { ok: false, error: 'UID inválido.' });
      const snap = perfLimpa(m.uid, m.snap);
      if (!snap) return answer(res, 400, { ok: false, error: 'Perfil inválido.' });
      if (!PERFIS.has(m.uid) && PERFIS.size >= PERFIS_MAX) {
        let velho = null, vt = Infinity;
        PERFIS.forEach((v, k) => { if (v.t < vt) { vt = v.t; velho = k; } });
        if (velho) PERFIS.delete(velho);
      }
      PERFIS.set(m.uid, { snap, t: Date.now() });
      perfSalva();
      answer(res, 200, { ok: true });
    });
    return true;
  }

  if (url.pathname === '/rank/report' && req.method === 'POST') {
    body(req, res, m => {
      if (!dupAuth(m, res)) return;
      const n = v => (Number.isFinite(v) && v >= 0 ? Math.min(1e6, Math.floor(v)) : 0);
      const ko = n(m.ko), kb = n(m.kb), agora = Date.now();
      let r = RANK.get(m.uid);
      if (!r) {
        if (RANK.size >= 20000) { answer(res, 503, { ok: false, error: 'Ranking cheio.' }); return; }
        r = { nm: 'Jogador', ko: 0, kb: 0, hora: agora, hk: 0 };
        RANK.set(m.uid, r);
        r.ko = Math.min(ko, RANK_LIM.inicial); r.kb = Math.min(kb, RANK_LIM.inicial);
      } else {
        if (agora - r.hora > 3600e3) { r.hora = agora; r.hk = 0; }
        const d = Math.max(0, ko - r.ko) + Math.max(0, kb - r.kb);
        const pode = Math.max(0, Math.min(RANK_LIM.porEnvio, RANK_LIM.porHora - r.hk));
        let k = d ? Math.min(1, pode / d) : 1;
        const sobe = (a, b) => (b > a ? a + Math.floor((b - a) * k) : a);
        const novoKo = sobe(r.ko, ko), novoKb = sobe(r.kb, kb);
        r.hk += (novoKo - r.ko) + (novoKb - r.kb); r.ko = novoKo; r.kb = novoKb;
      }
      const nm = cut(m.nm, 12).replace(/[<>&"]/g, '').trim();
      if (nm) r.nm = nm;
      answer(res, 200, { ok: true, ko: r.ko, kb: r.kb });
    });
    return true;
  }
  if (url.pathname === '/rank/top' && req.method === 'GET') {
    const mo = ['online', 'bots'].includes(url.searchParams.get('m')) ? url.searchParams.get('m') : 'geral';
    answer(res, 200, Object.assign({ ok: true, m: mo }, rankTop(mo, url.searchParams.get('uid'))));
    return true;
  }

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
  // ---------- Dupla Dinâmica ----------
  if (url.pathname === '/pres/ping' && req.method === 'POST') {
    body(req, res, m => {
      if (!dupAuth(m, res)) return;
      if (!PRES.has(m.uid) && PRES.size >= 20000) PRES.delete(PRES.keys().next().value);
      PRES.set(m.uid, { nm: cut(String(m.nm || ''), 12).replace(/[<>&"]/g, ''), s: cut(String(m.s || ''), 30).replace(/[<>&"]/g, ''), t: Math.max(0, Math.min(9, Math.floor(+m.t || 0))), e: ['real', 'team', 'pro', 'prime', 'dono'].includes(m.e) ? m.e : '', ts: Date.now() });
      answer(res, 200, { ok: true });
    });
    return true;
  }
  if (url.pathname === '/pres/get' && req.method === 'POST') {
    body(req, res, m => {
      if (!dupAuth(m, res)) return;
      const agora = Date.now(), out = [];
      for (const u of (Array.isArray(m.uids) ? m.uids.slice(0, 40) : [])) {
        if (!uidOk(u)) continue;
        const p = PRES.get(u);
        if (p && agora - p.ts < 75000) out.push({ uid: u, nm: p.nm, s: p.s, t: p.t, e: p.e });
      }
      answer(res, 200, { ok: true, on: out });
    });
    return true;
  }
  if (url.pathname === '/dupla/send' && req.method === 'POST') {
    body(req, res, m => {
      if (!dupAuth(m, res)) return;
      if (!uidOk(m.to) || m.to === m.uid) return answer(res, 400, { ok: false, error: 'UID do parceiro inválido.' });
      if (!DUP_KINDS.includes(m.k)) return answer(res, 400, { ok: false, error: 'Tipo inválido.' });
      let d = {};
      try { d = JSON.parse(JSON.stringify(m.d || {})); } catch (e) { d = {}; }
      if (JSON.stringify(d).length > 400) return answer(res, 400, { ok: false, error: 'Mensagem grande demais.' });
      const t = DUP.taxa.get(m.uid) || { t: Date.now(), n: 0 };
      if (Date.now() - t.t > 60000) { t.t = Date.now(); t.n = 0; }
      if (++t.n > 20) { DUP.taxa.set(m.uid, t); return answer(res, 429, { ok: false, error: 'Calma! Muitas mensagens. Espere 1 minuto.' }); }
      DUP.taxa.set(m.uid, t);
      if (m.k === 'pedido') {
        const chave = m.uid + '>' + m.to + '|' + new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
        const c = DUP.pedidos.get(chave) || 0;
        if (c >= 3) return answer(res, 429, { ok: false, error: 'Você já mandou 3 pedidos para esse jogador hoje.' });
        DUP.pedidos.set(chave, c + 1);
        if (DUP.pedidos.size > 20000) DUP.pedidos.delete(DUP.pedidos.keys().next().value);
      }
      if (m.k === 'convite') {
        const chave = 'c' + m.uid + '>' + m.to + '|' + new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
        const c = DUP.pedidos.get(chave) || 0;
        if (c >= 10) return answer(res, 429, { ok: false, error: 'Você já convidou esse jogador 10 vezes hoje.' });
        DUP.pedidos.set(chave, c + 1);
      }
      let L = DUP.box.get(m.to) || [];
      if (DUP_SUBST.includes(m.k)) L = L.filter(x => !(x.from === m.uid && x.k === m.k));
      if (L.length >= 60) L.shift();
      L.push({ id: crypto.randomBytes(8).toString('hex'), from: m.uid, nm: cut(String(m.nm || ''), 12).replace(/[<>&"]/g, ''), k: m.k, d, t: Date.now() });
      DUP.box.set(m.to, L);
      answer(res, 200, { ok: true });
    });
    return true;
  }
  if (url.pathname === '/dupla/box' && req.method === 'POST') {
    body(req, res, m => {
      if (!dupAuth(m, res)) return;
      let L = DUP.box.get(m.uid) || [];
      const ack = new Set(Array.isArray(m.ack) ? m.ack.slice(0, 100) : []);
      if (ack.size) { L = L.filter(x => !ack.has(x.id)); if (L.length) DUP.box.set(m.uid, L); else DUP.box.delete(m.uid); }
      answer(res, 200, { ok: true, msgs: L.slice(0, 30) });
    });
    return true;
  }
  // ---------- guildas ----------
  if (url.pathname.startsWith('/guilda/') && req.method === 'POST') {
    body(req, res, m => { if (!dupAuth(m, res)) return; try { guildaRota(url.pathname.slice(8), m, res); } catch (e) { answer(res, 500, { ok: false, error: 'Erro no servidor.' }); } });
    return true;
  }
  // ---------- painel dos verificados ----------
  if (url.pathname.startsWith('/live/') && ADM_KEY.length < 8) { answer(res, 503, { ok: false, error: 'Servidor sem ADM_KEY.' }); return true; }
  if (url.pathname === '/live/status' && req.method === 'POST') {
    body(req, res, m => {
      if (!liveAuth(m, res)) return;
      answer(res, 200, { ok: true, nome: LIVE.nomes.get(m.uid) || '', lim: limFor(m.uid), resta: liveResta(m.uid) });
    });
    return true;
  }
  if (url.pathname === '/live/code' && req.method === 'POST') {
    body(req, res, m => {
      if (!liveAuth(m, res)) return;
      const L = limFor(m.uid), alvo = m.alvo;
      if (!L.codigosDia) return answer(res, 403, { ok: false, error: 'Só verificados liberados pelo Dono podem gerar códigos.' });
      if (!uidOk(alvo)) return answer(res, 400, { ok: false, error: 'UID do jogador inválido (são 9 números).' });
      if (alvo === m.uid) return answer(res, 400, { ok: false, error: 'Esse é o seu próprio UID.' });
      if (LIVE.nomes.has(alvo)) return answer(res, 409, { ok: false, error: 'Esse jogador já é verificado.' });
      let c = LIVE.cod.get(m.uid);
      if (!c || c.d !== hojeBR()) { c = { d: hojeBR(), n: 0 }; LIVE.cod.set(m.uid, c); }
      if (c.n >= L.codigosDia) return answer(res, 429, { ok: false, error: 'Limite de ' + L.codigosDia + ' códigos por dia.' });
      c.n++;
      LIVE.bloq.delete(alvo); LIVE.por.set(alvo, m.uid); LIVE.nomes.set(alvo, cut(m.nome, 20).replace(/[<>&"]/g, '') || 'Verificado');
      LIVE.log.unshift({ t: Date.now(), de: m.uid, nome: LIVE.nomes.get(m.uid) || '', para: alvo, gem: 0, passe: 0, cod: 1 });
      LIVE.log.length = Math.min(LIVE.log.length, 100);
      answer(res, 200, { ok: true, code: liveCode(alvo), resta: liveResta(m.uid) });
    });
    return true;
  }
  if (url.pathname === '/live/give' && req.method === 'POST') {
    body(req, res, m => {
      if (!liveAuth(m, res)) return;
      const L = limFor(m.uid), alvo = m.alvo, gem = Number.isFinite(m.gem) ? Math.floor(m.gem) : 0, passe = !!m.passe;
      if (!uidOk(alvo)) return answer(res, 400, { ok: false, error: 'UID do jogador inválido (são 9 números).' });
      if (alvo === m.uid) return answer(res, 400, { ok: false, error: 'Você não pode dar para o seu próprio UID.' });
      if (gem < 0 || gem > L.gemEnvio) return answer(res, 400, { ok: false, error: 'Máximo de ' + L.gemEnvio + ' 💎 por envio.' });
      if (!gem && !passe) return answer(res, 400, { ok: false, error: 'Escolha diamantes ou o Passe.' });
      const u = liveUso(m.uid), ja = u.alvo[alvo] || 0;
      if (gem && u.gem + gem > L.gemDia) return answer(res, 429, { ok: false, error: 'Limite de hoje: faltam ' + (L.gemDia - u.gem) + ' 💎.' });
      if (gem && ja + gem > L.gemAlvoDia) return answer(res, 429, { ok: false, error: 'Este jogador já recebeu o máximo de hoje (' + L.gemAlvoDia + ' 💎).' });
      if (passe && u.passes >= L.passesDia) return answer(res, 429, { ok: false, error: 'Limite de ' + L.passesDia + ' Passes por dia.' });
      if (passe && LIVE.passou.has(alvo)) return answer(res, 409, { ok: false, error: 'Este jogador já ganhou o Passe por aqui.' });
      u.gem += gem; u.alvo[alvo] = ja + gem; if (passe) { u.passes++; LIVE.passou.add(alvo); }
      const id = crypto.randomBytes(8).toString('hex');
      const cmd = clean({ id, uid: alvo, ts: Date.now(), gem, passe: passe ? 1 : 0, by: LIVE.nomes.get(m.uid) || 'Verificado' });
      if (gifts.size >= 2000) gifts.delete(gifts.keys().next().value);
      gifts.set(id, { cmd, delivered: false });
      LIVE.log.unshift({ t: Date.now(), de: m.uid, nome: LIVE.nomes.get(m.uid) || '', para: alvo, gem, passe: passe ? 1 : 0 });
      LIVE.log.length = Math.min(LIVE.log.length, 100);
      answer(res, 200, { ok: true, resta: liveResta(m.uid) });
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
  if (url.pathname === '/adm/live/code' && req.method === 'POST') {
    body(req, res, m => {
      if (!uidOk(m.uid)) return answer(res, 400, { ok: false, error: 'UID inválido (9 números).' });
      LIVE.bloq.delete(m.uid); LIVE.por.delete(m.uid); LIVE.nomes.set(m.uid, cut(m.nome, 20).replace(/[<>&"]/g, ''));
      answer(res, 200, { ok: true, code: liveCode(m.uid), lim: LIVE_LIM });
    });
    return true;
  }
  if (url.pathname === '/adm/live/revoke' && req.method === 'POST') {
    body(req, res, m => {
      if (!uidOk(m.uid)) return answer(res, 400, { ok: false, error: 'UID inválido (9 números).' });
      LIVE.bloq.add(m.uid);
      // quem foi liberado por esse verificado perde o acesso junto
      for (const [f, por] of LIVE.por) if (por === m.uid) LIVE.bloq.add(f);
      answer(res, 200, { ok: true });
    });
    return true;
  }
  if (url.pathname === '/adm/live/log' && req.method === 'GET') {
    answer(res, 200, { ok: true, log: LIVE.log.slice(0, 30), bloq: [...LIVE.bloq], lim: LIVE_LIM });
    return true;
  }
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
const SPEC_MAX = 20;
let seq = 0;

const text = (v, d) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 24) : d);
const num = v => (Number.isFinite(v) ? Math.max(-1000, Math.min(1000, v)) : 0);
const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };
const state = r => ({ combat: true, roomId: r.id, code: r.code, mode: r.mode, league: r.league, host: r.host,
  count: r.players.size, started: r.started, specs: r.specs ? r.specs.size : 0, specNames: r.specs ? [...r.specs.values()].map(q => q.name) : [], players: [...r.players.values()],
  nb: r.nb || 0, rounds: r.rounds || 1, rn: r.rn || 1, score: r.score || {}, fmt: r.fmt || '' });
const update = r => io.to(r.id).emit('roomUpdate', state(r));
const teamSize = (r, t) => [...r.players.values()].filter(p => p.team === t).length;

function newRoom(opts) {
  let code = null;
  if (opts.private) {
    do { code = 'ON-' + Math.floor(1000 + Math.random() * 9000); }
    while ([...rooms.values()].some(r => r.code === code));
  }
  const r = { id: 'r' + (++seq), code, private: !!opts.private, mode: opts.mode, league: !!opts.league,
    host: null, started: false, fought: false, over: false, players: new Map(),
    nb: 0, botsAlive: 0, downs: new Set(), rounds: 1, rn: 1, score: {}, fmt: '', out: new Set(), ordem: [] };
  rooms.set(r.id, r);
  return r;
}

const PTY = new Map(); // chave da dupla de amigos -> sala
function enter(socket, r, data) {
  const t = TEAMS[r.mode] || { n: 2 };
  let team = 0;
  for (let i = 1; i < t.n; i++) if (teamSize(r, i) < teamSize(r, team)) team = i;
  const pty = data && typeof data.pty === 'string' ? data.pty : '';
  if (pty && TEAMS[r.mode]) {
    const mate = [...r.players.values()].find(p => r.pty && r.pty.get(p.id) === pty);
    if (mate) team = mate.team;
    else { const vazio = [...Array(t.n).keys()].find(i => teamSize(r, i) === 0); if (vazio !== undefined) team = vazio; }
    (r.pty = r.pty || new Map()).set(socket.id, pty);
  }
  const player = { id: socket.id, name: text(data.name, 'Jogador').slice(0, 12), skin: text(data.skin, 'Soldado'), team,
    uid: uidOk(data.uid) ? data.uid : '', dono: tokenOk(data.dt), emb: '' };
  player.emb = EMB_SALA.includes(data.emb) && (data.emb !== 'dono' || player.dono) ? data.emb : '';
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
  // espectador: só sai da lista de quem assiste
  if (r.specs && r.specs.delete(socket.id)) { update(r); return; }
  const lp = r.players.get(socket.id);
  if (lp && !lp.dead && r.started && !r.over && r.ordem) r.ordem.push(socket.id);
  r.players.delete(socket.id);
  io.to(r.id).emit('playerLeft', { id: socket.id });
  if (!r.players.size) { clearTimeout(r.rt); io.to(r.id).emit('roomClosed'); return rooms.delete(r.id); }
  if (r.host === socket.id) {
    r.host = r.players.keys().next().value;
    if (r.nb) { r.nb = 0; r.botsAlive = 0; io.to(r.id).emit('botsGone'); }
  }
  update(r);
  checkEnd(r);
}

// depois do primeiro abate, quando sobra um jogador (ou um time) a partida acaba
function checkEnd(r) {
  if (!r.fought || r.over) return;
  const alive = [...r.players.values()].filter(p => !p.dead);
  const sides = TEAMS[r.mode] ? new Set(alive.map(p => p.team)).size : alive.length + (r.botsAlive || 0);
  if (sides > 1) return;
  r.over = true;
  const winners = alive.map(p => p.id);
  if (r.fmt && !TEAMS[r.mode]) return fimEtapa(r, alive);
  if ((r.rounds || 1) <= 1) { io.to(r.id).emit('matchOver', { winners }); return; }
  // série de rodadas: quem ganha a rodada soma um ponto; vence quem chegar na maioria
  winners.forEach(id => { r.score[id] = (r.score[id] || 0) + 1; });
  const need = Math.floor(r.rounds / 2) + 1, top = Math.max(0, ...Object.values(r.score));
  const names = {};
  r.players.forEach(p => { names[p.id] = p.name; });
  if (top >= need || r.rn >= r.rounds) {
    const fin = Object.keys(r.score).filter(id => r.score[id] === top && r.players.has(id));
    io.to(r.id).emit('matchOver', { winners: fin, score: r.score, names, rn: r.rn, rounds: r.rounds, final: true });
    return;
  }
  io.to(r.id).emit('roundOver', { winners, score: r.score, names, rn: r.rn, rounds: r.rounds, wait: ROUND_WAIT });
  clearTimeout(r.rt);
  r.rt = setTimeout(() => novaRodada(r), ROUND_WAIT * 1000);
}

const CP_PTS = [15, 12, 10, 8, 6, 5, 4, 3, 2, 1];
function fimEtapa(r, alive) {
  const out = r.out || (r.out = new Set());
  // colocação: quem sobrou primeiro, depois quem morreu por último
  const rank = [...alive.map(p => p.id), ...r.ordem.slice().reverse()]
    .filter((id, i, a) => r.players.has(id) && !out.has(id) && a.indexOf(id) === i);
  const names = {};
  r.players.forEach(p => { names[p.id] = p.name; });
  if (r.fmt === 'liga') {
    rank.forEach((id, i) => { r.score[id] = (r.score[id] || 0) + (CP_PTS[i] || 0); });
    const ord = Object.keys(r.score).filter(id => r.players.has(id)).sort((a, b) => r.score[b] - r.score[a]);
    if (r.rn >= r.rounds) {
      const top = r.score[ord[0]];
      io.to(r.id).emit('matchOver', { winners: ord.filter(id => r.score[id] === top), score: r.score, names, rn: r.rn, rounds: r.rounds, fmt: 'liga', rank, final: true });
      return;
    }
    io.to(r.id).emit('roundOver', { winners: rank.slice(0, 1), score: r.score, names, rn: r.rn, rounds: r.rounds, fmt: 'liga', rank, wait: ROUND_WAIT });
  } else {
    const n = rank.length;
    if (n <= 2) {
      io.to(r.id).emit('matchOver', { winners: rank.slice(0, 1), names, rn: r.rn, rounds: r.rounds, fmt: 'chave', rank, n, final: true });
      return;
    }
    const k = Math.max(2, Math.ceil(n / 2));
    rank.slice(k).forEach(id => out.add(id));
    io.to(r.id).emit('roundOver', { winners: rank.slice(0, 1), names, rn: r.rn, rounds: r.rounds, fmt: 'chave', rank, n, adv: k, out: [...out], wait: ROUND_WAIT });
  }
  clearTimeout(r.rt);
  r.rt = setTimeout(() => novaRodada(r), ROUND_WAIT * 1000);
}

// começa a próxima rodada: todo mundo volta com a vida cheia
const ROUND_WAIT = 8;
function novaRodada(r) {
  if (!rooms.has(r.id) || !r.over) return;
  r.rn++;
  r.over = false;
  r.fought = false;
  r.botsAlive = r.nb || 0;
  r.downs = new Set();
  r.ordem = [];
  r.players.forEach(p => { p.dead = !!(r.out && r.out.has(p.id)); p.lastBy = null; });
  io.to(r.id).emit('roundStart', { rn: r.rn, rounds: r.rounds, nb: r.nb || 0, score: r.score, out: r.out ? [...r.out] : [], n: r.players.size - (r.out ? r.out.size : 0) });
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

// só aceita números e textos curtos no perfil que um jogador mostra para outro
const pfNum = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);
function pfClean(p) {
  if (!p || typeof p !== 'object') return null;
  const a = p.av && typeof p.av === 'object' ? p.av : {};
  return { nm: cut(p.nm, 12).replace(/[<>&"]/g, ''), uid: uidOk(p.uid) ? p.uid : '', lv: pfNum(p.lv, 999), xp: pfNum(p.xp, 100), cu: pfNum(p.cu, 1e8),
    rp: pfNum(p.rp, 999999), best: pfNum(p.best, 999999), g: pfNum(p.g, 1e7), w: pfNum(p.w, 1e7), pk: pfNum(p.pk, 1e8), ps: pfNum(p.ps, 1e9),
    cq: Array.isArray(p.cq) ? p.cq.slice(0, 24).map(v => (v ? 1 : 0)) : [],
    av: { t: ['skin', 'pet', 'letter', 'img'].includes(a.t) ? a.t : 'letter', id: cut(a.id, 40), c: /^#[0-9a-f]{6}$/i.test(a.c) ? a.c : '#7a45e0' },
    frm: cut(p.frm, 24), emb: ['real', 'team', 'pro'].includes(p.emb) ? p.emb : '', skin: cut(p.skin, 24) };
}

io.on('connection', socket => {
  const auth = socket.handshake.auth || {};

  // botão JOGAR: entra direto numa sala pública
  if (auth.mode !== 'room') {
    // Ranqueada Online: dupla de amigos (pty) cai na mesma sala e no mesmo time; os demais entram em salas todos-contra-todos
    const pty = typeof auth.pty === 'string' && /^\d{9}-\d{9}$/.test(auth.pty) && uidOk(auth.uid) && auth.pty.includes(auth.uid) ? auth.pty : '';
    let r = pty ? PTY.get(pty) : null;
    if (r && (!rooms.has(r.id) || r.fought || r.players.size >= MAX)) r = null;
    if (!r && pty) r = [...rooms.values()].find(q => !q.private && q.mode === 'duo' && !q.fought && q.players.size <= MAX - 2 && [0, 1, 2, 3].some(i => teamSize(q, i) === 0)) || newRoom({ mode: 'duo' });
    if (!r) r = [...rooms.values()].find(q => !q.private && q.mode === 'solo' && !q.fought && q.players.size < MAX) || newRoom({ mode: 'solo' });
    enter(socket, r, { pty });
    if (pty) PTY.set(pty, r);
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
    // modo espectador: entra a qualquer momento, só assiste e não ocupa vaga
    if (data.spec) {
      if (!r.specs) r.specs = new Map();
      if (r.specs.size >= SPEC_MAX) return reply(ack, { ok: false, error: 'Muitos espectadores na sala.' });
      leave(socket);
      r.specs.set(socket.id, { id: socket.id, name: text(data.name, 'Espectador').slice(0, 12) });
      socket.data.room = r.id;
      socket.join(r.id);
      reply(ack, { ok: true, spec: true, room: state(r) });
      update(r);
      return;
    }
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
    if (!r || r.started || !r.players.has(socket.id) || !Number.isInteger(t) || t < 0 || t >= m.n) return reply(ack, { ok: false, error: 'Não dá para trocar agora.' });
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
    const nb = !TEAMS[r.mode] && data && Number.isInteger(data.bots) ? Math.max(0, Math.min(8, data.bots)) : 0;
    const rd = data && [1, 3, 5].includes(data.rounds) ? data.rounds : 1;
    if (r.players.size + nb < MIN_START) return reply(ack, { ok: false, error: 'Faltam jogadores.' });
    // campeonato na sala: Liga (pontos por colocação em cada etapa) ou Chave (mata-mata por fases)
    const fm = !TEAMS[r.mode] && data && ['liga', 'chave'].includes(data.fmt) ? data.fmt : '';
    let rd2 = rd;
    if (fm === 'liga') rd2 = [3, 5, 7].includes(data.rounds) ? data.rounds : 3;
    if (fm === 'chave') {
      if (r.players.size < 2) return reply(ack, { ok: false, error: 'A chave precisa de pelo menos 2 jogadores.' });
      let k = r.players.size; rd2 = 0;
      while (k > 1) { rd2++; k = k > 2 ? Math.max(2, Math.ceil(k / 2)) : 1; }
    }
    r.fmt = fm; r.out = new Set(); r.ordem = [];
    r.nb = nb; r.botsAlive = nb; r.downs = new Set(); r.rounds = rd2; r.rn = 1; r.score = {};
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
      name: text(m.name, p.name).slice(0, 12), skin: text(m.skin, p.skin), cm: m.cm ? 1 : 0,
      w: Number.isInteger(m.w) && m.w >= -1 && m.w < 64 ? m.w : -1,
      dn: m.dn ? 1 : 0, st: Number.isInteger(m.st) && m.st >= 0 && m.st <= 2 ? m.st : 0, hl: Number.isInteger(m.hl) && m.hl >= 0 && m.hl <= 3 ? m.hl : 0, emb: EMB_SALA.includes(m.emb) && (m.emb !== 'dono' || p.dono) ? m.emb : '' });
    socket.to(r.id).volatile.emit('playerMoved', p);
  });

  // ---------- combate ----------
  // quem atirou avisa o acerto; o servidor confere e entrega para quem foi atingido
  socket.on('hit', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || r.over || (r.private && !r.started) || !limit(socket, 'hits', 60)) return;
    const p = r.players.get(socket.id), t = r.players.get(m.id);
    if (p && !p.dead && r.nb && r.host && r.host !== socket.id && typeof m.id === 'string' && /^B\d{1,2}$/.test(m.id)) {
      const db = Number(m.d);
      if (db > 0) io.to(r.host).emit('botHit', { id: m.id, d: Math.min(500, db), by: socket.id });
      return;
    }
    if (!p || !t || p === t || t.dead) return;
    if (TEAMS[r.mode] && p.team === t.team) return;
    const d = Number(m.d);
    if (!(d > 0)) return;
    t.lastBy = p.id;
    t.lastAt = Date.now();
    io.to(t.id).emit('hit', { by: p.id, d: Math.min(500, d) });
  });

  // ---------- bots: o dono da sala simula e o servidor só repassa ----------
  const isBot = v => typeof v === 'string' && /^B\d{1,2}$/.test(v);
  socket.on('bots', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.nb || r.host !== socket.id || r.over || !Array.isArray(m.l) || !limit(socket, 'bts', 20)) return;
    const l = m.l.slice(0, 8).filter(b => Array.isArray(b) && isBot(String(b[0])))
      .map(b => [String(b[0]), num(b[1]), num(b[2]), num(b[3]), num(b[4]), Number.isInteger(b[5]) && b[5] >= -1 && b[5] < 64 ? b[5] : -1, b[6] ? 1 : 0]);
    socket.to(r.id).volatile.emit('bots', { l });
  });
  socket.on('botAtk', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.nb || r.host !== socket.id || r.over || !limit(socket, 'batk', 80)) return;
    const t = r.players.get(m.id), d = Number(m.d);
    if (!t || t.dead || !(d > 0) || !isBot(String(m.by))) return;
    t.lastBy = String(m.by);
    t.lastAt = Date.now();
    io.to(t.id).emit('hit', { by: t.lastBy, d: Math.min(500, d) });
  });
  socket.on('botDown', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.nb || r.host !== socket.id || r.over || !limit(socket, 'bdn', 20)) return;
    const id = String(m.id);
    if (!isBot(id) || r.downs.has(id)) return;
    r.downs.add(id);
    r.botsAlive = Math.max(0, (r.botsAlive || 0) - 1);
    r.fought = true;
    const k = r.players.get(m.by) || null;
    io.to(r.id).emit('playerKilled', { id, name: 'Bot ' + id.slice(1), by: k ? k.id : null, byName: k ? k.name : null });
    checkEnd(r);
  });

  // só para os outros verem e ouvirem o tiro
  socket.on('shot', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.players.has(socket.id) || !limit(socket, 'shots', 15)) return;
    socket.to(r.id).volatile.emit('shot', { id: socket.id, w: Number.isInteger(m.w) ? m.w : 0,
      a: [0, 1, 2].map(i => num(m.a && m.a[i])), b: [0, 1, 2].map(i => num(m.b && m.b[i])) });
  });

  // efeitos que todos precisam ver: granadas, paredes de gel e carros (o servidor só repassa)
  socket.on('fx', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.players.has(socket.id) || r.over || !limit(socket, 'fxs', 30)) return;
    const k = m.k, n = v => num(Number(v)), o = { id: socket.id, k };
    if (k === 'g' || k === 'f') { for (const f of ['x', 'y', 'z', 'vx', 'vy', 'vz']) o[f] = n(m[f]); }
    else if (k === 'gel') { Object.assign(o, { x: n(m.x), z: n(m.z), hw: n(m.hw), hd: n(m.hd), s: text(m.s, '') }); }
    else if (k === 'gd') { Object.assign(o, { x: n(m.x), z: n(m.z), d: Math.max(0, Math.min(1000, Number(m.d) || 0)) }); }
    else if (k === 'c') {
      if (!Number.isInteger(m.i) || m.i < 0 || m.i > 63) return;
      Object.assign(o, { i: m.i, x: n(m.x), z: n(m.z), h: Number.isFinite(m.h) ? m.h : 0, vx: n(m.vx), vz: n(m.vz), dead: !!m.dead, on: !!m.on });
      socket.to(r.id).volatile.emit('fx', o);
      return;
    } else return;
    socket.to(r.id).emit('fx', o);
  });

  socket.on('playerDied', () => {
    const r = rooms.get(socket.data.room);
    if (!r) return;
    const p = r.players.get(socket.id);
    if (!p || p.dead) return;
    p.dead = true;
    p.deadAt = Date.now();
    p.dn = 0;
    r.ordem.push(p.id);
    r.fought = true;
    const recent = p.lastBy && Date.now() - p.lastAt < 20000;
    const k = recent ? r.players.get(p.lastBy) : null;
    const bk = recent && /^B\d{1,2}$/.test(String(p.lastBy));
    io.to(r.id).emit('playerKilled', { id: p.id, name: p.name, by: k ? k.id : bk ? p.lastBy : null,
      byName: k ? k.name : bk ? 'Bot ' + p.lastBy.slice(1) : null });
    checkEnd(r);
  });

  // capa com a logo da equipe: guarda a de cada jogador e mostra para a sala
  socket.on('capa', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !r.players.has(socket.id) || !limit(socket, 'capas', 3)) return;
    const c = cape(m && m.c);
    socket.data.capa = c;
    socket.to(r.id).emit('capa', { id: socket.id, c });
    for (const id of r.players.keys()) {
      const other = id !== socket.id && io.sockets.sockets.get(id);
      if (other && other.data.capa) socket.emit('capa', { id, c: other.data.capa });
    }
  });

  // inventário: cada jogador informa o próprio, quem assiste (aliado ou espectador) vê
  socket.on('inv', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.players.has(socket.id) || !limit(socket, 'invs', 4)) return;
    const n = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);
    const o = {
      s: Array.isArray(m.s) ? m.s.slice(0, 3).map(q => (Array.isArray(q) ? [Number.isInteger(q[0]) && q[0] >= -1 && q[0] < 64 ? q[0] : -1, n(q[1], 999)] : [-1, 0])) : [],
      c: n(m.c, 2), r: n(m.r, 999), rp: n(m.rp, 999), m: n(m.m, 20), g: n(m.g, 20), vl: n(m.vl, 3), vd: n(m.vd, 500),
      hl: n(m.hl, 3), hd: n(m.hd, 500), b: n(m.b, 3), gr: n(m.gr, 20), gf: n(m.gf, 20), mn: n(m.mn, 20), hp: n(m.hp, 200),
    };
    socket.to(r.id).emit('inv', Object.assign({ id: socket.id }, o));
  });

  // nocaute: aliado levanta quem caiu ou revive quem morreu (o servidor confere time, estado e distância)
  const perto = (a, b, d) => Math.hypot((a.x || 0) - (b.x || 0), (a.z || 0) - (b.z || 0)) <= d;
  socket.on('revive', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || r.over || !TEAMS[r.mode] || !limit(socket, 'revs', 4)) return;
    const p = r.players.get(socket.id), t = typeof m.id === 'string' ? r.players.get(m.id) : null;
    if (!p || !t || p === t || p.dead || p.team !== t.team || !perto(p, t, 8)) return;
    if (m.k === 'up') {
      if (t.dead || !t.dn) return;
      io.to(t.id).emit('lift', { by: p.id });
    } else if (m.k === 'dead') {
      if (!t.dead || Date.now() - (t.deadAt || 0) > 70000 || (t.revs || 0) >= 2) return;
      t.dead = false; t.dn = 0; t.revs = (t.revs || 0) + 1;
      const i = r.ordem.indexOf(t.id);
      if (i >= 0) r.ordem.splice(i, 1);
      io.to(r.id).emit('revived', { id: t.id, by: p.id });
    }
  });
  // pistola de cura: quem atirou avisa, o servidor confere o time e entrega a cura
  socket.on('heal', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || r.over || !TEAMS[r.mode] || !limit(socket, 'heals', 6)) return;
    const p = r.players.get(socket.id), t = typeof m.id === 'string' ? r.players.get(m.id) : null;
    if (!p || !t || p === t || p.dead || t.dead || p.team !== t.team || !perto(p, t, 70)) return;
    io.to(t.id).emit('healed', { by: p.id, a: 25 });
  });

  // Eletroterapia (Dra. Íris): 3 de vida por segundo no aliado ligado, até 50 m, sem acumular
  socket.on('vinculo', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || r.over || !TEAMS[r.mode] || !limit(socket, 'vincs', 3)) return;
    const p = r.players.get(socket.id), t = typeof m.id === 'string' ? r.players.get(m.id) : null, now = Date.now();
    if (!p || !t || p === t || p.dead || t.dead || p.team !== t.team || !perto(p, t, 52)) return;
    if (now - (socket.data.vinc || 0) < 900 || now - (t.vincAt || 0) < 900) return;
    socket.data.vinc = t.vincAt = now;
    io.to(t.id).emit('vinculado', { by: p.id });
  });

  // gelo (parede) colocado por um jogador: avisa os outros da sala
  socket.on('gel', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || !r.players.has(socket.id) || !limit(socket, 'gels', 3)) return;
    const x = Number(m.x), z = Number(m.z), hw = Number(m.hw), hd = Number(m.hd);
    if (![x, z, hw, hd].every(Number.isFinite) || Math.abs(x) > 400 || Math.abs(z) > 400) return;
    socket.to(r.id).emit('gel', { id: socket.id, x, z, hw: hw < hd ? 0.34 : 1.25, hd: hw < hd ? 1.25 : 0.34 });
  });

  // perfil de outro jogador da sala: quem pede pergunta, o dono do perfil responde e o servidor só entrega
  socket.on('profReq', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || typeof m.id !== 'string' || !limit(socket, 'prq', 4)) return;
    const t = r.players.has(m.id) && io.sockets.sockets.get(m.id);
    if (t) t.emit('profReq', { from: socket.id });
  });
  socket.on('profRes', m => {
    const r = rooms.get(socket.data.room);
    if (!r || !m || typeof m.to !== 'string' || !limit(socket, 'prs', 8)) return;
    const t = io.sockets.sockets.get(m.to), p = pfClean(m.p);
    if (t && p && t.data.room === socket.data.room) t.emit('profRes', { from: socket.id, p });
  });

  socket.on('leaveRoom', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

web.listen(process.env.PORT || 3000, () => console.log('Servidor no ar'));
