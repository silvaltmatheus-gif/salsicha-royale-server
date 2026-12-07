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

function api(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!['/adm/login', '/adm/check', '/adm/give', '/adm/live/code', '/adm/live/revoke', '/adm/live/log', '/live/status', '/live/give', '/live/code', '/dupla/send', '/dupla/box', '/pres/ping', '/pres/get', '/rank/report', '/rank/top', '/inbox', '/inbox/ack'].includes(url.pathname)) return false;
  if (req.method === 'OPTIONS') { answer(res, 200, {}); return true; }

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
  count: r.players.size, started: r.started, specs: r.specs ? r.specs.size : 0, players: [...r.players.values()] });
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
  r.players.delete(socket.id);
  io.to(r.id).emit('playerLeft', { id: socket.id });
  if (!r.players.size) { io.to(r.id).emit('roomClosed'); return rooms.delete(r.id); }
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
      w: Number.isInteger(m.w) && m.w >= -1 && m.w < 64 ? m.w : -1, emb: EMB_SALA.includes(m.emb) && (m.emb !== 'dono' || p.dono) ? m.emb : '' });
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
    r.fought = true;
    const k = p.lastBy && Date.now() - p.lastAt < 20000 ? r.players.get(p.lastBy) : null;
    io.to(r.id).emit('playerKilled', { id: p.id, name: p.name, by: k ? k.id : null, byName: k ? k.name : null });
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

  socket.on('leaveRoom', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

web.listen(process.env.PORT || 3000, () => console.log('Servidor no ar'));
