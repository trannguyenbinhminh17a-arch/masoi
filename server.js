const express = require('express');
const http = require('http');
const path = require('path');
const { randomUUID } = require('crypto');
const { Server } = require('socket.io');
const Redis = require('ioredis');

const PORT = process.env.PORT || 3000;
const ROOM_TTL = 2 * 60 * 60; // phòng không hoạt động 2 giờ thì xóa

const app = express();
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', (req, res) => res.send('ok'));
const server = http.createServer(app);
const io = new Server(server);

const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
if (!redis) console.warn('Chưa có REDIS_URL: phòng sẽ mất khi server khởi động lại.');

const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const AVATARS = ['🐰', '🐱', '🦊', '🐻', '🐸', '🐼', '🐵', '🐶', '🐨', '🐯'];
const PASSIVE = 'Chơi như Dân làng, chưa có năng lực riêng.';

const ROLES = {
  'Sói thường': { team: 'wolf', emoji: '🐺', desc: 'Mỗi đêm cùng bầy chọn một người để ăn thịt.' },
  'Sói Alpha': { team: 'wolf', emoji: '🐺', desc: 'Sói. Chơi như Sói thường trong bản này.' },
  'Sói Tuyết': { team: 'wolf', emoji: '🐺', desc: 'Sói. Chơi như Sói thường trong bản này.' },
  'Sói Bí Ẩn': { team: 'wolf', emoji: '🐺', desc: 'Sói. Chơi như Sói thường trong bản này.' },
  'Dân làng': { team: 'village', emoji: '🧑‍🌾', desc: 'Tìm ra Sói và treo cổ chúng.' },
  'Tiên tri': { team: 'village', power: 'seer', emoji: '🔮', desc: 'Mỗi đêm soi vai của một người. Chỉ bạn thấy kết quả.' },
  'Bảo vệ': { team: 'village', power: 'guard', emoji: '🛡️', desc: 'Mỗi đêm bảo vệ một người khỏi Sói. Không bảo vệ một người hai đêm liên tiếp.' },
  'Thợ săn': { team: 'village', power: 'hunter', emoji: '🏹', desc: 'Khi chết, được bắn một người theo ý mình.' },
  'Phù thủy': { team: 'village', power: 'witch', emoji: '🧪', desc: 'Có một bình cứu và một bình độc, mỗi loại dùng một lần.' },
  'Thầy bói': { team: 'village', power: 'fortune', emoji: '🪄', desc: 'Mỗi đêm chọn một người còn sống, vai của họ hiện cho cả phòng.' },
  'Già làng': { team: 'village', emoji: '👴', desc: PASSIVE },
  'Thị trưởng': { team: 'village', emoji: '🎩', desc: PASSIVE },
  'Cô gái bán diêm': { team: 'village', emoji: '🔥', desc: PASSIVE },
  'Thầy tu': { team: 'village', emoji: '⛪', desc: PASSIVE },
  'Người lính': { team: 'village', emoji: '🪖', desc: PASSIVE },
  'Ngư dân': { team: 'village', emoji: '🎣', desc: PASSIVE },
  'Kẻ lang thang': { team: 'neutral', power: 'wanderer', emoji: '🥾', desc: 'Thắng khi bị dân treo cổ.' },
  'Cupid': { team: 'neutral', power: 'cupid', emoji: '💘', desc: 'Đêm đầu chọn hai người làm cặp đôi. Một người chết thì người kia chết theo.' },
  'Thằng hề': { team: 'neutral', emoji: '🤡', desc: PASSIVE },
  'Hồn ma': { team: 'neutral', emoji: '👻', desc: PASSIVE },
};

const SPECIAL_VILLAGE = ['Thợ săn', 'Phù thủy', 'Thầy bói', 'Già làng', 'Thị trưởng', 'Cô gái bán diêm', 'Thầy tu', 'Người lính', 'Ngư dân'];
const SPECIAL_NEUTRAL = ['Kẻ lang thang', 'Cupid', 'Thằng hề', 'Hồn ma'];
const WOLF_VARIANTS = ['Sói Alpha', 'Sói Tuyết', 'Sói Bí Ẩn'];
const TIMED_HANDLERS = {}; // điền bên dưới

// ---------- tiện ích ----------
const now = () => Date.now();
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || a));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const byId = (room, id) => room.players.find(p => p.id === id);
const alivePlayers = room => room.players.filter(p => p.alive);
const nameOf = (room, id) => byId(room, id)?.name ?? '?';
const isWolf = role => ROLES[role]?.team === 'wolf';
const powerOf = role => ROLES[role]?.power;

// ---------- cân bằng lá bài ----------
function balance(n) {
  const r = {};
  if (n <= 5) { r['Sói thường'] = 1; return r; }
  const wolves = Math.max(2, Math.round(n / 4));
  if (n >= 10 && wolves >= 3) {
    r['Sói thường'] = wolves - 1;
    r[pick(WOLF_VARIANTS)] = 1;
  } else {
    r['Sói thường'] = wolves;
  }
  r['Tiên tri'] = 1;
  r['Bảo vệ'] = 1;
  const extra = Math.floor(n / 2) - 1;
  const pool = shuffle([...SPECIAL_VILLAGE]);
  if (extra > 0) r[pick(SPECIAL_NEUTRAL)] = 1;
  for (let i = 1; i < extra && pool.length; i++) r[pool.pop()] = 1;
  return r;
}

function buildRoleList(room) {
  const n = room.players.length;
  const list = [];
  for (const [name, count] of Object.entries(room.roles)) {
    for (let i = 0; i < count; i++) list.push(name);
  }
  if (list.length > n) throw new Error(`Đang chọn ${list.length} lá cho ${n} người. Hãy bớt lá.`);
  while (list.length < n) list.push('Dân làng');
  const wolves = list.filter(isWolf).length;
  if (wolves < 1) throw new Error('Phải có ít nhất 1 Sói.');
  if (wolves >= n - wolves) throw new Error('Số Sói phải ít hơn số dân.');
  return shuffle(list);
}

// ---------- lưu trữ ----------
function newRoom(code, hostId) {
  return {
    code, hostId, max: 10, auto: true, roles: balance(0),
    settings: { talk: 60, vote: 30 },
    phase: 'lobby', phaseEnds: 0, players: [],
    nightNo: 0, dayNo: 0, acts: {}, victim: null, wolvesDone: false,
    lovers: [], pendingHunters: [], nextStep: null, lynch: null, winner: null,
    witchHealUsed: false, witchPoisonUsed: false, votes: {},
    log: [], chat: [], timer: null, updated: now(),
  };
}

function serialize(room) {
  const { timer, ...rest } = room;
  return JSON.stringify(rest);
}

async function saveRoom(room) {
  room.updated = now();
  if (redis) await redis.set(`room:${room.code}`, serialize(room), 'EX', ROOM_TTL).catch(e => console.error(e));
}

async function loadRoom(code) {
  if (!code) return null;
  if (rooms.has(code)) return rooms.get(code);
  if (!redis) return null;
  const raw = await redis.get(`room:${code}`).catch(() => null);
  if (!raw) return null;
  const room = JSON.parse(raw);
  room.timer = null;
  rooms.set(code, room);
  if (TIMED_HANDLERS[room.phase]) scheduleTimer(room); // khôi phục đếm ngược sau khi server restart
  return room;
}

function broadcast(room) {
  for (const p of room.players) {
    if (p.socketId) io.to(p.socketId).emit('state', viewFor(room, p.id));
  }
}

async function commit(room) {
  await saveRoom(room);
  broadcast(room);
}

function viewFor(room, pid) {
  const me = byId(room, pid);
  const over = room.phase === 'over';
  const showRole = p => (over || (p.id === pid && room.phase !== 'lobby' && room.phase !== 'starting')) ? p.role : null;
  const tally = {};
  for (const t of Object.values(room.votes)) tally[t] = (tally[t] || 0) + 1;
  const wolfIds = room.players.filter(p => isWolf(p.role)).map(p => p.id);
  return {
    code: room.code, phase: room.phase, phaseEnds: room.phaseEnds, serverNow: now(),
    hostId: room.hostId, max: room.max, roles: room.roles, auto: room.auto, settings: room.settings,
    nightNo: room.nightNo, dayNo: room.dayNo, wolvesDone: room.wolvesDone,
    lynch: room.lynch, winner: room.winner, tally,
    players: room.players.map(p => ({
      id: p.id, name: p.name, avatar: p.avatar, alive: p.alive, online: p.online, role: showRole(p),
    })),
    log: room.log, chat: room.chat,
    me: me ? {
      id: me.id,
      role: showRole(me),
      alive: me.alive,
      privates: me.privates || [],
      night: room.acts[pid] || null,
      lastProtect: me.lastProtect,
      hunter: room.pendingHunters.includes(pid),
      vote: room.votes[pid] || null,
      pack: isWolf(me.role) ? wolfIds : [],
      preview: powerOf(me.role) === 'witch' && room.wolvesDone ? room.victim : null,
      items: { healUsed: room.witchHealUsed, poisonUsed: room.witchPoisonUsed },
    } : null,
  };
}

// ---------- ghi nhật ký & thay đổi trạng thái ----------
function addEvent(room, text, kind = 'info') {
  room.log.push({ id: randomUUID(), text, kind });
  if (room.log.length > 200) room.log.shift();
}

function scheduleTimer(room) {
  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    room.timer = null;
    const h = TIMED_HANDLERS[room.phase];
    if (h) h(room);
  }, Math.max(0, room.phaseEnds - now()));
}

function setPhase(room, phase, secs = 0) {
  room.phase = phase;
  room.phaseEnds = secs ? now() + secs * 1000 : 0;
  clearTimeout(room.timer);
  room.timer = null;
  if (secs) scheduleTimer(room);
  commit(room);
}

function removePlayer(room, pid) {
  room.players = room.players.filter(p => p.id !== pid);
  if (room.hostId === pid && room.players.length) room.hostId = room.players[0].id;
  if (room.auto) room.roles = balance(room.players.length);
}

// ---------- bắt đầu ván ----------
function startGame(room) {
  let list;
  try { list = buildRoleList(room); } catch (e) { return e.message; }
  room.players.forEach((p, i) => { p.role = list[i]; p.alive = true; p.privates = []; p.lastProtect = null; });
  Object.assign(room, {
    nightNo: 0, dayNo: 0, acts: {}, victim: null, wolvesDone: false, lovers: [],
    pendingHunters: [], nextStep: null, lynch: null, winner: null,
    witchHealUsed: false, witchPoisonUsed: false, votes: {}, log: [], chat: [],
  });
  addEvent(room, 'Ván bắt đầu. Hãy giữ kín vai của mình.');
  setPhase(room, 'starting', 7);
  return null;
}

// ---------- đêm ----------
function beginNight(room) {
  room.nightNo += 1;
  room.acts = {};
  room.victim = null;
  room.wolvesDone = false;
  addEvent(room, `Đêm thứ ${room.nightNo} bắt đầu.`);
  setPhase(room, 'night', 45);
  progressNight(room);
}

function needsToAct(room, p) {
  if (!p.alive || !p.online) return false;
  const power = powerOf(p.role);
  if (isWolf(p.role)) return true;
  if (['seer', 'guard', 'witch', 'fortune'].includes(power)) return true;
  return power === 'cupid' && room.nightNo === 1;
}

function resolveWolves(room, wolves) {
  const counts = {};
  for (const w of wolves) {
    const t = room.acts[w.id]?.target;
    if (t) counts[t] = (counts[t] || 0) + 1;
  }
  const entries = Object.entries(counts);
  if (!entries.length) return null;
  const max = Math.max(...entries.map(e => e[1]));
  return pick(entries.filter(e => e[1] === max).map(e => e[0]));
}

function progressNight(room) {
  if (room.phase !== 'night') return;
  const wolves = room.players.filter(p => p.alive && isWolf(p.role));
  if (!room.wolvesDone && wolves.filter(p => p.online).every(p => room.acts[p.id])) {
    room.wolvesDone = true;
    room.victim = resolveWolves(room, wolves);
  }
  const waiting = room.players.filter(p => needsToAct(room, p) && !room.acts[p.id]);
  if (waiting.length === 0) return endNight(room);
  commit(room);
}

function endNight(room) {
  if (room.phase !== 'night') return;
  const find = power => room.players.find(p => p.alive && powerOf(p.role) === power);
  const actOf = p => (p && room.acts[p.id]) || null;
  const guard = find('guard'), witch = find('witch'), seer = find('seer');
  const fortune = find('fortune'), cupid = find('cupid');
  const gAct = actOf(guard), wAct = actOf(witch), sAct = actOf(seer);
  const fAct = actOf(fortune), cAct = actOf(cupid);
  const victim = room.victim;
  const died = [];

  if (guard && gAct?.target) guard.lastProtect = gAct.target;

  if (victim) {
    const guarded = gAct?.target === victim;
    let healed = false;
    if (!guarded && wAct?.type === 'heal' && !room.witchHealUsed) {
      room.witchHealUsed = true;
      healed = true;
    }
    if (!guarded && !healed) died.push([victim, 'bị Sói ăn']);
  }
  if (wAct?.type === 'poison' && wAct.target && !room.witchPoisonUsed) {
    room.witchPoisonUsed = true;
    died.push([wAct.target, 'bị đầu độc']);
  }
  if (seer && sAct?.target) {
    const t = byId(room, sAct.target);
    if (t) seer.privates.push(`${t.name} là ${t.role}.`);
  }
  if (fortune && fAct?.target) {
    const t = byId(room, fAct.target);
    if (t?.alive) addEvent(room, `Thầy bói lộ vai: ${t.name} là ${t.role}.`, 'reveal');
  }
  if (room.nightNo === 1 && cupid && cAct?.targets) {
    room.lovers = cAct.targets.slice();
    const [a, b] = room.lovers;
    byId(room, a)?.privates.push(`Bạn là người yêu của ${nameOf(room, b)}.`);
    byId(room, b)?.privates.push(`Bạn là người yêu của ${nameOf(room, a)}.`);
  }

  for (const [pid, cause] of died) killPlayer(room, pid, cause);
  room.acts = {};
  room.victim = null;
  room.wolvesDone = false;
  afterDeaths(room, 'day');
}

// ---------- chết, thợ săn, thắng ----------
function killPlayer(room, pid, cause) {
  const p = byId(room, pid);
  if (!p || !p.alive) return;
  p.alive = false;
  addEvent(room, `${p.name} ${cause}.`, 'death');
  if (powerOf(p.role) === 'hunter' && !room.pendingHunters.includes(pid)) room.pendingHunters.push(pid);
  if (room.lovers.includes(pid)) {
    const other = room.lovers.find(x => x !== pid);
    if (other) killPlayer(room, other, 'chết vì tình yêu');
  }
}

function checkWinner(room) {
  const living = alivePlayers(room);
  const wolves = living.filter(p => isWolf(p.role)).length;
  const others = living.length - wolves;
  if (wolves === 0) return 'village';
  if (wolves >= others) return 'wolf';
  return null;
}

function afterDeaths(room, next) {
  room.nextStep = next;
  const w = checkWinner(room);
  if (w) return endGame(room, w);
  if (room.pendingHunters.length) return setPhase(room, 'hunter', 20);
  return next === 'day' ? beginDay(room) : beginNight(room);
}

function hunterTimeout(room) {
  room.pendingHunters = [];
  afterDeaths(room, room.nextStep);
}

function endGame(room, winner) {
  room.winner = winner;
  addEvent(room, 'Trò chơi kết thúc.');
  setPhase(room, 'over', 0);
}

// ---------- ngày ----------
function beginDay(room) {
  room.dayNo += 1;
  room.votes = {};
  addEvent(room, `Ngày thứ ${room.dayNo} bắt đầu. Hãy thảo luận.`);
  setPhase(room, 'talk', room.settings.talk);
}

function beginVote(room) {
  room.votes = {};
  setPhase(room, 'vote', room.settings.vote);
}

function endVote(room) {
  if (room.phase !== 'vote') return;
  const tally = {};
  for (const t of Object.values(room.votes)) tally[t] = (tally[t] || 0) + 1;
  const entries = Object.entries(tally).sort((a, b) => b[1] - a[1]);
  const top = entries[0];
  const tie = entries.length > 1 && entries[1][1] === top?.[1];
  const living = alivePlayers(room).length;
  if (top && !tie && top[1] * 2 > living) {
    room.lynch = top[0];
    addEvent(room, `${nameOf(room, room.lynch)} bị đưa ra treo cổ. Có 30 giây để trăn trối.`);
    return setPhase(room, 'last', 30);
  }
  addEvent(room, 'Hôm nay không ai bị treo cổ.');
  afterDeaths(room, 'night');
}

function endLast(room) {
  if (room.phase !== 'last') return;
  const pid = room.lynch;
  room.lynch = null;
  const p = byId(room, pid);
  killPlayer(room, pid, 'bị treo cổ');
  if (p && powerOf(p.role) === 'wanderer') return endGame(room, 'wanderer');
  afterDeaths(room, 'night');
}

Object.assign(TIMED_HANDLERS, {
  starting: beginNight,
  night: endNight,
  talk: beginVote,
  vote: endVote,
  last: endLast,
  hunter: hunterTimeout,
});

// ---------- kiểm tra hành động ----------
function okTarget(room, id, pid, { nonWolf = false, notSelf = false } = {}) {
  const t = byId(room, id);
  if (!t || !t.alive) return false;
  if (nonWolf && isWolf(t.role)) return false;
  if (notSelf && id === pid) return false;
  return true;
}

function canChat(room, p) {
  if (room.phase === 'lobby' || room.phase === 'over') return true;
  if (room.phase === 'talk') return p.alive;
  if (room.phase === 'last') return room.lynch === p.id;
  return false;
}

// ---------- kết nối ----------
const roomOf = socket => (socket.data.code ? loadRoom(socket.data.code) : null);
const meOf = (room, socket) => (room ? byId(room, socket.data.pid) : null);

async function joinRoom(socket, room, name, pid, cb) {
  let p = byId(room, pid);
  if (p) {
    p.online = true;
    p.socketId = socket.id;
  } else {
    if (room.phase !== 'lobby') return cb({ error: 'Phòng đang chơi, không vào thêm được.' });
    if (room.players.length >= room.max) return cb({ error: 'Phòng đã đủ người.' });
    p = {
      id: pid,
      name: String(name || 'Người chơi').trim().slice(0, 16) || 'Người chơi',
      avatar: AVATARS.find(a => !room.players.some(x => x.avatar === a)) || AVATARS[0],
      alive: true, online: true, socketId: socket.id, role: null, privates: [], lastProtect: null,
    };
    room.players.push(p);
    if (room.auto) room.roles = balance(room.players.length);
  }
  socket.data.pid = pid;
  socket.data.code = room.code;
  socket.emit('meta', { roles: ROLES, avatars: AVATARS });
  cb({ ok: true, code: room.code });
  commit(room);
}

io.on('connection', socket => {
  socket.data.chatTimes = [];

  socket.on('create', async ({ name, pid } = {}, cb = () => {}) => {
    let code;
    do {
      code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
    } while (await loadRoom(code));
    const room = newRoom(code, pid);
    rooms.set(code, room);
    joinRoom(socket, room, name, pid, cb);
  });

  socket.on('join', async ({ code, name, pid } = {}, cb = () => {}) => {
    const room = await loadRoom(String(code || '').toUpperCase());
    if (!room) return cb({ error: 'Không tìm thấy phòng. Kiểm tra lại mã.' });
    joinRoom(socket, room, name, pid, cb);
  });

  socket.on('settings', async (d = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.phase !== 'lobby') return cb({ error: 'Chỉ chủ phòng chỉnh được lúc sảnh chờ.' });
    if (d.max != null) {
      const m = clamp(d.max, 5, 20);
      if (m < room.players.length) return cb({ error: `Đang có ${room.players.length} người, không đặt tối đa ${m} được.` });
      room.max = m;
    }
    if (d.talk != null) room.settings.talk = clamp(d.talk, 30, 180);
    if (d.vote != null) room.settings.vote = clamp(d.vote, 15, 90);
    cb({ ok: true });
    commit(room);
  });

  socket.on('setRole', async ({ name, delta } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.phase !== 'lobby' || !ROLES[name]) return cb({ error: 'Không thể chỉnh lá lúc này.' });
    const max = name === 'Dân làng' ? 20 : isWolf(name) ? 10 : 3;
    const next = clamp((room.roles[name] || 0) + Number(delta), 0, max);
    if (next === 0) delete room.roles[name];
    else room.roles[name] = next;
    room.auto = false;
    cb({ ok: true });
    commit(room);
  });

  socket.on('balance', async (_, cb = () => {}) => {
    const room = await roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.phase !== 'lobby') return cb({ error: 'Không thể cân bằng lúc này.' });
    room.roles = balance(room.players.length);
    room.auto = true;
    cb({ ok: true });
    commit(room);
  });

  socket.on('avatar', async ({ avatar } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    const p = meOf(room, socket);
    if (!room || !p || room.phase !== 'lobby' || !AVATARS.includes(avatar)) return cb({ error: 'Không đổi được ảnh đại diện.' });
    if (room.players.some(x => x.avatar === avatar && x.id !== p.id)) return cb({ error: 'Ảnh này đã có người chọn.' });
    p.avatar = avatar;
    cb({ ok: true });
    commit(room);
  });

  socket.on('kick', async ({ pid: target } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.phase !== 'lobby' || target === room.hostId) return cb({ error: 'Không thể đuổi người này.' });
    const p = byId(room, target);
    if (!p) return cb({ error: 'Không tìm thấy người chơi.' });
    if (p.socketId) io.to(p.socketId).emit('kicked');
    removePlayer(room, target);
    cb({ ok: true });
    commit(room);
  });

  socket.on('leave', async (_, cb = () => {}) => {
    const room = await roomOf(socket);
    if (room && room.phase === 'lobby') removePlayer(room, socket.data.pid);
    socket.data.code = null;
    cb({ ok: true });
    if (room) commit(room);
  });

  socket.on('start', async (_, cb = () => {}) => {
    const room = await roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.phase !== 'lobby') return cb({ error: 'Không thể bắt đầu lúc này.' });
    if (room.players.length < 5) return cb({ error: 'Cần ít nhất 5 người để bắt đầu.' });
    const err = startGame(room);
    cb(err ? { error: err } : { ok: true });
  });

  socket.on('night', async ({ type, target, targets } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    const p = meOf(room, socket);
    if (!room || !p || room.phase !== 'night' || !p.alive) return cb({ error: 'Không thể làm lúc này.' });
    const power = powerOf(p.role);
    let ok = false;
    if (isWolf(p.role) && type === 'kill') {
      ok = !room.wolvesDone && okTarget(room, target, p.id, { nonWolf: true, notSelf: true });
    } else if (power === 'seer' && type === 'check') {
      ok = okTarget(room, target, p.id, { notSelf: true });
    } else if (power === 'guard' && type === 'protect') {
      ok = okTarget(room, target, p.id) && target !== p.lastProtect;
    } else if (power === 'witch' && room.wolvesDone) {
      if (type === 'heal') ok = !room.witchHealUsed;
      else if (type === 'poison') ok = !room.witchPoisonUsed && okTarget(room, target, p.id, { notSelf: true });
      else if (type === 'pass') ok = true;
    } else if (power === 'fortune' && type === 'fortune') {
      ok = okTarget(room, target, p.id, { notSelf: true });
    } else if (power === 'cupid' && room.nightNo === 1 && type === 'lovers') {
      ok = Array.isArray(targets) && targets.length === 2 && targets[0] !== targets[1] &&
        targets.every(t => okTarget(room, t, p.id));
    }
    if (!ok) return cb({ error: 'Lựa chọn không hợp lệ.' });
    room.acts[p.id] = { type, target: target || null, targets: targets || null };
    cb({ ok: true });
    progressNight(room);
  });

  socket.on('vote', async ({ target } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    const p = meOf(room, socket);
    if (!room || !p || room.phase !== 'vote' || !p.alive || !okTarget(room, target, p.id, { notSelf: true })) {
      return cb({ error: 'Không thể bỏ phiếu.' });
    }
    room.votes[p.id] = target;
    cb({ ok: true });
    commit(room);
  });

  socket.on('shoot', async ({ target } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    const p = meOf(room, socket);
    if (!room || !p || room.phase !== 'hunter' || !room.pendingHunters.includes(p.id) ||
        !okTarget(room, target, p.id, { notSelf: true })) {
      return cb({ error: 'Không thể bắn người này.' });
    }
    room.pendingHunters = room.pendingHunters.filter(x => x !== p.id);
    cb({ ok: true });
    killPlayer(room, target, 'bị Thợ săn bắn');
    afterDeaths(room, room.nextStep);
  });

  socket.on('chat', async ({ text } = {}, cb = () => {}) => {
    const room = await roomOf(socket);
    const p = meOf(room, socket);
    if (!room || !p) return;
    const msg = String(text || '').trim().slice(0, 200);
    if (!msg || !canChat(room, p)) return;
    const t = now();
    socket.data.chatTimes = socket.data.chatTimes.filter(x => t - x < 10000);
    if (socket.data.chatTimes.length >= 5) return cb({ error: 'Nhắn chậm lại một chút.' });
    socket.data.chatTimes.push(t);
    room.chat.push({ id: randomUUID(), name: p.name, text: msg, dead: !p.alive });
    if (room.chat.length > 100) room.chat.shift();
    cb({ ok: true });
    commit(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.code);
    if (!room) return;
    const p = byId(room, socket.data.pid);
    if (!p || p.socketId !== socket.id) return;
    p.online = false;
    p.socketId = null;
    if (room.phase === 'night') progressNight(room);
    else commit(room);
  });
});

// Dọn phòng cũ trong bộ nhớ
setInterval(() => {
  const cutoff = now() - ROOM_TTL * 1000;
  for (const [code, room] of rooms) {
    if (room.updated < cutoff && !room.players.some(p => p.online)) {
      clearTimeout(room.timer);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log(`Ma Sói đang chạy ở cổng ${PORT}`));
