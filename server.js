'use strict';
/*
 * Respawn - gaming portal and online matchmaking server.
 *
 * Zero dependencies: only Node built-ins, so there is NO node_modules and
 * nothing to `npm install`.  Needs Node 14 or newer.
 *
 *     node server.js              ->  http://localhost:3000
 *     PORT=8080 node server.js    ->  another port
 *
 * The server never simulates the battle.  It pairs two players and then runs
 * a lockstep clock: every TURN_MS it broadcasts a numbered "turn" holding the
 * cards the players dropped since the previous turn.  Both browsers feed the
 * same turns into the same deterministic game, so the two screens stay
 * identical.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const TURN_MS = Number(process.env.TURN_MS) || 50;     // one turn = 3 game ticks of 1/60 s
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_MATCH_MS = 6 * 60 * 1000;                    // a battle lasts 3 minutes; this is only a safety net
const END_GRACE_MS = 20 * 1000;                        // keep feeding turns to a player who is still catching up
const MAX_MSG = 16 * 1024;
const BASE_DECK = ['warrior','archer','brute','fireball','barrel'];
const CARD_IDS = new Set('warrior archer brute raven fireball barrel log tornado knight princess electro_giant dragon barbarians hog_rider goblins minions arrows valkyrie wizard musketeer pekka goblin_barrel skeleton_army rage meteor zap ice_spirit cannon inferno_tower goblin_hut barbarian_hut elixir_collector heal freeze poison balloon dark_prince three_musketeers ice_wizard golem lumberjack x_bow shieldmaiden berserker axe_thrower spear_guard wolf_riders frost_troll rune_guardian storm_sage longship shield_breaker raven_swarm ice_golem flame_archer skeleton_knights fire_scout ballista watchtower rune_smith wolf_den blessing blizzard venom_cloud rune_archer frost_giant berserk_hound shield_ram storm_caller draugr_pack ember_sapper rune_tower mega_knight sparky electro_wizard firecracker bandit royal_giant royal_recruits guards ram_rider miner graveyard lightning rocket earthquake'.split(' '));
const EMOTES = new Set(['👑','😂','😡','😭','👍','🐔','😎','⚔️','❤️','🛡️','🐺','🔥','❄️']);
const ARENA_STEPS = [{at:0,id:'fjord'},{at:500,id:'frozen'},{at:1200,id:'lava'},{at:2300,id:'forest'},{at:3400,id:'valhalla'}];
const arenaForTrophies = (n) => ARENA_STEPS.filter(a => n >= a.at).slice(-1)[0].id;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/* ---------------------------------------------------------------- HTTP */

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm'
};

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch (_) { res.writeHead(400); res.end('Bad request'); return; }

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  const requestPath = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, '.' + requestPath);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
});

/* ----------------------------------------------- minimal WebSocket (RFC 6455) */

function frame(opcode, payload) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}
const textFrame = (s) => frame(0x1, Buffer.from(s));
const closeFrame = (code) => frame(0x8, Buffer.from([code >> 8, code & 255]));
const PING = frame(0x9, Buffer.alloc(0));

const clients = new Set();
let waiting = null;                                   // Clash of Vikings queue
const ARENA_WAIT_MS = 12000;
const ARENA_MAX_PLAYERS = 10;
const ARENA_FIGHTERS = new Set(['nova','bramble','zip','ember','frost','rook','volt','mako','wisp','atlas','riff','lyra']);
const ARENA_BOT_FIGHTERS = ['nova','bramble','zip','ember','frost','rook','volt','mako','wisp','atlas','riff','lyra'];
const ARENA_GADGETS = new Set('nova_pulse nova_phase bramble_bulwark bramble_thorns zip_afterburn zip_smoke ember_scope ember_flare frost_field frost_shell rook_fortify rook_quake volt_overclock volt_arc mako_tide mako_spray wisp_phase wisp_orbs atlas_slam atlas_armor riff_echo riff_amp lyra_roots lyra_bloom'.split(' '));
const ARENA_STAR_POWERS = new Set('nova_charge nova_resonance bramble_bark bramble_regrowth zip_legs zip_trigger ember_focus ember_hot frost_chill frost_guard rook_wall rook_shell volt_circuit volt_static mako_hunter mako_current wisp_veil wisp_echo atlas_frame atlas_momentum riff_ampstar riff_rhythm lyra_vines lyra_bloomstar'.split(' '));
let arenaWaiting = [];
let arenaQueueTimer = null;

class Client {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.partLen = 0;
    this.binary = false;
    this.alive = true;
    this.dead = false;
    this.hello = null;
    this.match = null;
    this.side = 0;
    this.arenaMatch = null;
    this.arenaSide = -1;
    this.ended = false;
    this.lastEmoteAt = 0;
    this.badMessages = 0;
    clients.add(this);
    socket.on('data', (d) => this.onData(d));
    // http.Server keeps half-closed sockets open, so a vanished browser would
    // otherwise stay "connected" (and could be matched) until the next heartbeat.
    socket.on('end', () => this.terminate());
    socket.on('close', () => this.drop());
    socket.on('error', () => this.drop());
  }

  raw(buf) { if (!this.dead && this.socket.writable) this.socket.write(buf); }
  send(obj) { this.raw(textFrame(JSON.stringify(obj))); }

  close(code) {
    if (this.dead) return;
    try { this.socket.end(closeFrame(code)); } catch (e) { /* already gone */ }
    this.drop();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  terminate() { this.drop(); this.socket.destroy(); }

  drop() {
    if (this.dead) return;
    this.dead = true;
    clients.delete(this);
    if (waiting === this) waiting = null;
    leave(this);
    leaveArena(this);
  }

  onData(chunk) {
    this.alive = true;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const rsv = b[0] & 0x70;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (rsv || !masked) return this.close(1002);                 // browsers always mask
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) return this.close(1009);
        len = b.readUInt32BE(6); off = 10;
      }
      if (len > MAX_MSG) return this.close(1009);
      if (b.length < off + 4 + len) return;                        // wait for the rest
      const data = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) data[i] = b[off + 4 + i] ^ b[off + (i & 3)];
      this.buf = b.subarray(off + 4 + len);
      if (!this.onFrame(op, fin, data)) return;
    }
  }

  onFrame(op, fin, data) {
    if (op === 0x8) { this.close(1000); return false; }
    if (op === 0x9) { this.raw(frame(0xA, data)); return true; }   // ping -> pong
    if (op === 0xA) return true;                                    // pong
    if (op === 0x0 || op === 0x1 || op === 0x2) {
      if (op === 0x0) { if (!this.parts.length) { this.close(1002); return false; } }
      else { if (this.parts.length) { this.close(1002); return false; } this.binary = op === 0x2; }
      this.parts.push(data);
      this.partLen += data.length;
      if (this.partLen > MAX_MSG) { this.close(1009); return false; }
      if (fin) {
        const msg = Buffer.concat(this.parts);
        this.parts = [];
        this.partLen = 0;
        if (!this.binary) this.message(msg.toString('utf8'));
      }
      return true;
    }
    this.close(1002);
    return false;
  }

  message(text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { this.badMessages++; if (this.badMessages <= 3) console.warn('[ws] invalid JSON from client'); return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    switch (m.t) {
      case 'find': find(this, m); break;
      case 'cancel': if (waiting === this) waiting = null; break;
      case 'p': playCard(this, m); break;
      case 'e': sendEmote(this, m); break;
      case 'h': checkHash(this, m); break;
      case 'end': finished(this); break;
      case 'leave': leave(this); break;
      case 'arena_find': findArena(this, m); break;
      case 'arena_cancel': leaveArenaQueue(this); this.send({ t: 'arena_cancelled' }); break;
      case 'arena_state': relayArena(this, 'arena_state', m); break;
      case 'arena_shot': relayArena(this, 'arena_shot', m); break;
      case 'arena_leave': leaveArena(this); break;
      default: break;
    }
  }
}

server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  const isWs = String(req.headers.upgrade || '').toLowerCase() === 'websocket';
  if (!key || !isWs || (req.url || '').split('?')[0] !== '/ws') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  const c = new Client(socket);
  if (head && head.length) c.onData(head);
});

/* ----------------------------------------------------- matchmaking & turns */

// The server only bounds sizes; each game validates the real content itself.
const cleanDeck = (d) => { if (!Array.isArray(d) || d.length < 5 || d.length > 8) return BASE_DECK.slice(); const deck = d.map((x) => typeof x === 'string' ? x : ''); return deck.every((x) => CARD_IDS.has(x)) && new Set(deck).size === deck.length ? deck : BASE_DECK.slice(); };
const cleanEmotes = (a) => Array.isArray(a) ? [...new Set(a.filter((x) => typeof x === 'string' && EMOTES.has(x)))].slice(0, 6) : ['👑','😂','😡','😭','👍','🐔'];
const cleanTrophies = (n) => Number.isFinite(Number(n)) ? Math.max(0, Math.min(100000, Math.floor(Number(n)))) : 0;
const cleanRune = (r) => (/^[a-z]{0,12}$/.test(String(r || '')) ? String(r || '') : '');
const cleanName = (n) => String(n || 'Viking').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 16) || 'Viking';
const cleanPlayerLevel = (n) => Number.isInteger(Number(n)) ? Math.max(1, Math.min(100, Number(n))) : 1;

// Arena Rivals has its own queue and lightweight real-time state relay.
// Two human slots are available; the game fills the other team slots with bots.
const cleanArenaName = (n) => String(n || 'Rookie').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 16) || 'Rookie';
function findArena(c, m) {
  if (c.arenaMatch) leaveArena(c);
  leaveArenaQueue(c);
  c.arenaName = cleanArenaName(m.name);
  c.arenaFighter = ARENA_FIGHTERS.has(m.fighter) ? m.fighter : 'nova';
  c.arenaGadget = ARENA_GADGETS.has(m.gadget) ? m.gadget : 'nova_pulse';
  c.arenaStarPower = ARENA_STAR_POWERS.has(m.starPower) ? m.starPower : 'nova_charge';
  if (arenaWaiting.includes(c)) return;
  arenaWaiting.push(c);
  c.send({ t: 'arena_wait', waitMs: ARENA_WAIT_MS, maxPlayers: ARENA_MAX_PLAYERS });
  notifyArenaQueue();
  if (arenaWaiting.length >= ARENA_MAX_PLAYERS) {
    const players = arenaWaiting.splice(0, ARENA_MAX_PLAYERS).filter(p => !p.dead);
    clearTimeout(arenaQueueTimer); arenaQueueTimer = null;
    startArenaMatch(players);
  } else if (!arenaQueueTimer) {
    arenaQueueTimer = setTimeout(() => {
      arenaQueueTimer = null;
      const players = arenaWaiting.splice(0, ARENA_MAX_PLAYERS).filter(p => !p.dead);
      if (players.length) startArenaMatch(players);
    }, ARENA_WAIT_MS);
  }
}
function notifyArenaQueue() {
  const update = { t: 'arena_queue', players: arenaWaiting.filter(p => !p.dead).length, maxPlayers: ARENA_MAX_PLAYERS, waitMs: ARENA_WAIT_MS };
  for (const p of arenaWaiting) if (!p.dead) p.send(update);
}
function leaveArenaQueue(c) {
  const i = arenaWaiting.indexOf(c);
  if (i !== -1) arenaWaiting.splice(i, 1);
  if (!arenaWaiting.length && arenaQueueTimer) {
    clearTimeout(arenaQueueTimer); arenaQueueTimer = null;
  }
  notifyArenaQueue();
}
function startArenaMatch(players) {
  const matchPlayers = players.slice(0, ARENA_MAX_PLAYERS);
  const match = {
    id: crypto.randomBytes(8).toString('hex'),
    players: matchPlayers,
    seed: 1 + Math.floor(Math.random() * 0x7fffffff),
    startedAt: Date.now(),
    closed: false
  };
  match.players.forEach((p, side) => { p.arenaMatch = match; p.arenaSide = side; });
  const roster = Array.from({length: ARENA_MAX_PLAYERS}, (_, side) => {
    const p = match.players[side];
    return p
      ? { name: p.arenaName, fighter: p.arenaFighter, gadget: p.arenaGadget, starPower: p.arenaStarPower, side, bot: false }
      : { name: ['Guard','Scout','Ranger','Vanguard','Striker'][side % 5] + ' Bot', fighter: ARENA_BOT_FIGHTERS[(side + (match.seed % ARENA_BOT_FIGHTERS.length)) % ARENA_BOT_FIGHTERS.length], side, bot: true };
  });
  match.players.forEach((p, side) => p.send({
    t: 'arena_start', matchId: match.id, seed: match.seed, side,
    name: p.arenaName, players: roster, realPlayers: match.players.length,
    maxPlayers: ARENA_MAX_PLAYERS, botSlots: ARENA_MAX_PLAYERS - match.players.length
  }));
}
function relayArena(c, type, m) {
  const match = c.arenaMatch;
  if (!match || match.closed) return;
  if (type === 'arena_state') {
    const x = Number(m.x), y = Number(m.y), hp = Number(m.hp), max = Number(m.max), power = Number(m.power), face = Number(m.face);
    const vx = Number(m.vx), vy = Number(m.vy), buffTime = Number(m.buffTime), buffSpeed = Number(m.buffSpeed), buffDamage = Number(m.buffDamage), buffRate = Number(m.buffRate), shield = Number(m.shield), slow = Number(m.slow), charge = Number(m.charge);
    if (![x,y,hp,face].every(Number.isFinite) || x < 0 || x > 2600 || y < 0 || y > 1800) return;
    const bounded = (v, fallback, lo, hi) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
    for (const other of match.players) if (other !== c && !other.dead && other.arenaMatch === match)
      other.send({ t: type, side: c.arenaSide, x, y, vx: bounded(vx,0,-20,20), vy: bounded(vy,0,-20,20), hp: Math.max(0, Math.min(400, hp)), max: Number.isFinite(max) ? Math.max(1, Math.min(400, max)) : 120, power: Number.isFinite(power) ? Math.max(0, Math.min(20, Math.floor(power))) : 0, buffTime: bounded(buffTime,0,0,10000), buffSpeed: bounded(buffSpeed,1,.5,2), buffDamage: bounded(buffDamage,1,.5,3), buffRate: bounded(buffRate,1,.3,2), shield: bounded(shield,0,0,10000), slow: bounded(slow,0,0,10000), charge: bounded(charge,0,0,100), face, name: c.arenaName });
  } else {
    const x=Number(m.x), y=Number(m.y), vx=Number(m.vx), vy=Number(m.vy), damage=Number(m.damage), shotType=String(m.shotType||'bolt');
    const fighterType=String(m.fighterType||'nova');
    const life=Number(m.life), splash=Number(m.splash), slow=Number(m.slow), pierce=Number(m.pierce), homing=!!m.homing;
    if (![x,y,vx,vy,damage].every(Number.isFinite) || x<0 || x>2600 || y<0 || y>1800 || Math.abs(vx)>20 || Math.abs(vy)>20 || damage<1 || damage>60 || !['bolt','spread','heavy','lob'].includes(shotType)) return;
    const bounded = (v, fallback, lo, hi) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
    for (const other of match.players) if (other !== c && !other.dead && other.arenaMatch === match)
      other.send({ t: type, side: c.arenaSide, x, y, vx, vy, damage, shotType, fighterType: ARENA_FIGHTERS.has(fighterType) ? fighterType : 'nova', life: bounded(life,75,1,300), splash: bounded(splash,0,0,220), slow: bounded(slow,0,0,5000), pierce: bounded(pierce,0,0,10), homing });
  }
}
function leaveArena(c) {
  leaveArenaQueue(c);
  const match = c.arenaMatch;
  if (!match) return;
  c.arenaMatch = null;
  const index = match.players.indexOf(c);
  if (index !== -1) match.players.splice(index, 1);
  for (const other of match.players) if (!other.dead && other.arenaMatch === match)
    other.send({ t: 'arena_player_left', side: c.arenaSide, name: c.arenaName });
  if (!match.players.length) match.closed = true;
}

function cleanLv(o) {
  const out = {};
  if (o && typeof o === 'object') {
    for (const k of Object.keys(o).slice(0, 48)) {
      const v = Number(o[k]);
      if (/^[a-z0-9_]{1,20}$/.test(k) && Number.isInteger(v) && v >= 1 && v <= 5) out[k] = v;
    }
  }
  return out;
}

function find(c, m) {
  if (c.match) leave(c);                               // searching again after a battle
  if (waiting === c) return;
  c.hello = { deck: cleanDeck(m.deck), rune: cleanRune(m.rune), lv: cleanLv(m.lv), name: cleanName(m.name), level: cleanPlayerLevel(m.level), trophies: cleanTrophies(m.trophies), emotes: cleanEmotes(m.emotes) };
  c.ended = false;
  if (waiting && !waiting.dead) {
    const a = waiting;
    waiting = null;
    startMatch(a, c);
  } else {
    waiting = c;
    c.send({ t: 'wait' });
  }
}

function startMatch(a, b) {
  const players = Math.random() < 0.5 ? [a, b] : [b, a];            // random sides
  const m = {
    players, n: 0, cmds: [[], []], hashes: new Map(),
    timer: null, endTimer: null, closed: false, t0: Date.now(),
  };
  players.forEach((p, i) => { p.match = m; p.side = i; p.ended = false; });
  const start = {
    t: 'start',
    seed: 1 + Math.floor(Math.random() * 0x7fffffff),
    decks: players.map((p) => p.hello.deck),
    runes: players.map((p) => p.hello.rune),
    lv: players.map((p) => p.hello.lv),
    names: players.map((p) => p.hello.name),
    levels: players.map((p) => p.hello.level),
    arena: arenaForTrophies(Math.min(players[0].hello.trophies, players[1].hello.trophies)),
  };
  players.forEach((p, i) => p.send(Object.assign({ side: i }, start)));
  m.timer = setInterval(() => turn(m), TURN_MS);
}

function turn(m) {
  if (m.closed) return;
  if (Date.now() - m.t0 > MAX_MATCH_MS) { closeMatch(m); return; }
  m.n += 1;
  const c = [];
  for (let s = 0; s < 2; s++) for (const x of m.cmds[s]) c.push([s, ...x]);   // same order for everyone
  m.cmds = [[], []];
  const f = textFrame(JSON.stringify({ t: 'T', n: m.n, c }));
  for (const p of m.players) p.raw(f);
}

function playCard(c, m) {
  const mt = c.match;
  if (!mt || mt.closed || c.ended) return;
  const { i, id, x, y } = m;
  if (!Number.isInteger(i) || i < 0 || i > 3) return;
  if (typeof id !== 'string' || id.length > 20 || !c.hello || !c.hello.deck.includes(id)) { if (++c.badMessages <= 5) console.warn('[ws] rejected card action: card not in validated deck'); return; }
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 360 || y < 0 || y > 540) return;
  const q = mt.cmds[c.side];
  if (q.length >= 4 || q.some((cmd) => cmd[0] === i && cmd[1] === id)) return;       // per-turn flood / duplicate-slot guard
  q.push([i, id, Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
}

// Emotes are ephemeral battle messages, not simulation commands. Validate ownership
// and rate-limit them server-side before relaying to the opponent.
function sendEmote(c, m) {
  const mt = c.match;
  if (!mt || mt.closed || c.ended || !c.hello || typeof m.emote !== 'string' || !EMOTES.has(m.emote) || !c.hello.emotes.includes(m.emote)) return;
  const now = Date.now();
  if (now - c.lastEmoteAt < 650) return;
  c.lastEmoteAt = now;
  const other = mt.players[1 - c.side];
  if (other && !other.dead && other.match === mt) other.send({ t: 'e', side: c.side, emote: m.emote });
}

// Players report a checksum of their game every few seconds.  If the two
// disagree the games have drifted apart, so stop instead of lying to them.
function checkHash(c, m) {
  const mt = c.match;
  if (!mt || mt.closed || !Number.isInteger(m.n) || m.n < 1 || m.n > mt.n || !Number.isInteger(m.h)) return;
  const e = mt.hashes.get(m.n) || [null, null];
  e[c.side] = m.h;
  if (e[0] !== null && e[1] !== null) {
    mt.hashes.delete(m.n);
    if (e[0] !== e[1]) {
      console.error('[desync] match ' + mt.players.map(p => p.hello && p.hello.name || 'Viking').join(' vs ') + ' diverged at turn ' + m.n + ' hashes=' + e[0] + '/' + e[1]);
      for (const p of mt.players) if (!p.dead) p.send({ t: 'bad', n: m.n });
      closeMatch(mt);
    }
  } else {
    mt.hashes.set(m.n, e);
    if (mt.hashes.size > 50) mt.hashes.delete(mt.hashes.keys().next().value);
  }
}

// A player's game reached its end (king down or time up).
function finished(c) {
  const mt = c.match;
  if (!mt || mt.closed) return;
  c.ended = true;
  if (mt.players.every((p) => p.ended || p.dead)) closeMatch(mt);
  else if (!mt.endTimer) mt.endTimer = setTimeout(() => closeMatch(mt), END_GRACE_MS);
}

// Leaving before the end is a forfeit; leaving after the end is not.
function leave(c) {
  const mt = c.match;
  if (!mt) return;
  c.match = null;
  if (mt.closed) return;
  if (!c.ended) {
    const other = mt.players[1 - c.side];
    if (other && other.match === mt && !other.dead) other.send({ t: 'left' });
    closeMatch(mt);
  } else if (mt.players.every((p) => p.match !== mt)) {
    closeMatch(mt);
  }
}

function closeMatch(m) {
  if (m.closed) return;
  m.closed = true;
  clearInterval(m.timer);
  clearTimeout(m.endTimer);
  for (const p of m.players) if (p.match === m) p.match = null;
}

// Keep idle connections alive through proxies and drop dead ones.
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) { c.terminate(); continue; }
    c.alive = false;
    c.raw(PING);
  }
}, 25000).unref();

/* --------------------------------------------------------------- start */

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('Port ' + PORT + ' is already in use. Close the other server (the old socket.io one?) or use another port, e.g. PORT=' + (PORT + 1) + ' node server.js');
  } else {
    console.error(e);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log('Respawn server is running');
  console.log('  This computer : http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if ((i.family === 'IPv4' || i.family === 4) && !i.internal) console.log('  Same Wi-Fi    : http://' + i.address + ':' + PORT);
    }
  }
});
