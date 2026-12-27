/**
 * MOTION CRICKET 3D — Authoritative Game & Pairing Server (Bulletproof Edition)
 * Made by Siddharth Sadhwani
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Serve from /public first, and also fallback to project root in case files were uploaded flat from mobile
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { maxAge: 0, etag: false }));
}
app.use('/css', express.static(path.join(PUBLIC_DIR, 'css')));
app.use('/js', express.static(path.join(PUBLIC_DIR, 'js')));
app.use(express.static(ROOT_DIR, { maxAge: 0, etag: false, index: false }));

// Smart file resolver: handles both nested (public/css/styles.css) and flat uploads
function resolveFile(...candidates) {
  for (const rel of candidates) {
    const full = path.join(ROOT_DIR, rel);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST'],
  },
  pingInterval: 10000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e5,
});

// ---------------------------------------------------------------------------
// Room & Authoritative Match State Storage
// ---------------------------------------------------------------------------
const rooms = new Map();
const ROOM_TTL_MS = 1000 * 60 * 60 * 3;

function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < 6; i++) {
    id += chars[crypto.randomInt(0, chars.length)];
  }
  return rooms.has(id) ? generateRoomId() : id;
}

function createInitialMatchState(config = {}) {
  const totalOvers = Math.max(1, Math.min(50, Number(config.overs) || 5));
  const mode = ['practice', 'match', 'challenge'].includes(config.mode) ? config.mode : 'match';
  const target = mode === 'challenge' ? Math.max(12, totalOvers * 12) : Number(config.target) || null;
  return {
    mode,
    teamName: 'SIDDHARTH XI',
    batterName: config.batterName || 'SIDDHARTH',
    handedness: config.handedness === 'left' ? 'left' : 'right',
    totalOvers,
    maxWickets: 10,
    target,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0 },
    fours: 0,
    sixes: 0,
    ballsFaced: 0,
    lastBalls: [],
    currentOverBalls: [],
    shotLog: [],
    bestShot: null,
    dismissals: [],
    lastDelivery: null,
    isFreeHit: false,
    isMatchOver: false,
    resultText: '',
    updatedAt: Date.now(),
  };
}

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function computeStats(state) {
  const oversFloat = state.legalBalls / 6;
  const runRate = oversFloat > 0 ? state.runs / oversFloat : 0;
  const strikeRate = state.ballsFaced > 0 ? (state.runs / state.ballsFaced) * 100 : 0;
  const ballsRemaining = Math.max(0, state.totalOvers * 6 - state.legalBalls);
  let requiredRunRate = null;
  if (state.target !== null && ballsRemaining > 0) {
    const needed = Math.max(0, state.target - state.runs);
    requiredRunRate = needed / (ballsRemaining / 6);
  }
  return {
    oversText: formatOvers(state.legalBalls),
    runRate: Number(runRate.toFixed(2)),
    strikeRate: Number(strikeRate.toFixed(1)),
    requiredRunRate: requiredRunRate !== null ? Number(requiredRunRate.toFixed(2)) : null,
    ballsRemaining,
    totalExtras:
      state.extras.wides + state.extras.noBalls + state.extras.byes + state.extras.legByes,
  };
}

function serializeRoom(room) {
  return {
    roomId: room.roomId,
    tvConnected: Boolean(room.tvSocketId),
    phoneConnected: Boolean(room.phoneSocketId),
    phoneInfo: room.phoneInfo,
    match: {
      ...room.match,
      stats: computeStats(room.match),
    },
  };
}

function getOrCreateRoom(roomId) {
  const clean = String(roomId || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!clean) return null;
  if (!rooms.has(clean)) {
    rooms.set(clean, {
      roomId: clean,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      tvSocketId: null,
      phoneSocketId: null,
      phoneInfo: { calibrated: false, handedness: 'right', sensorMode: 'unknown' },
      match: createInitialMatchState(),
      lastMotionTs: 0,
    });
  }
  return rooms.get(clean);
}

function applyDeliveryOutcome(room, payload = {}) {
  const m = room.match;
  if (m.mode !== 'practice' && m.isMatchOver) return m;

  const extraType = payload.extraType || null;
  const runsOffBat = Math.max(0, Math.min(6, Number(payload.runsOffBat) || 0));
  const extraRuns = Math.max(0, Math.min(6, Number(payload.extraRuns) || 0));
  const isWicket =
    Boolean(payload.isWicket) &&
    !(m.isFreeHit && ['caught', 'bowled', 'lbw'].includes(String(payload.wicketType || '').toLowerCase()));
  const wicketType = isWicket ? String(payload.wicketType || 'Bowled') : null;
  const speedKmh = Number(payload.speedKmh) || 0;
  const shotName = payload.shotName || 'Leave';
  const timing = payload.timing || 'MISSED';
  const deliveryType = payload.deliveryType || 'Good Length';
  const bowlerName = payload.bowlerName || 'A. SHARMA';

  let label = '0';
  let totalAdded = 0;

  if (extraType === 'wide') {
    const w = 1 + extraRuns;
    m.extras.wides += w;
    totalAdded = w;
    label = extraRuns > 0 ? `${w}Wd` : 'Wd';
    m.isFreeHit = false;
  } else if (extraType === 'noBall') {
    const nb = 1 + runsOffBat + extraRuns;
    m.extras.noBalls += 1;
    totalAdded = nb;
    if (runsOffBat === 4) m.fours += 1;
    if (runsOffBat === 6) m.sixes += 1;
    m.ballsFaced += 1;
    label = runsOffBat > 0 ? `${nb}Nb` : 'Nb';
    m.isFreeHit = true;
  } else if (extraType === 'bye') {
    const b = Math.max(1, extraRuns || runsOffBat);
    m.extras.byes += b;
    m.legalBalls += 1;
    m.ballsFaced += 1;
    totalAdded = b;
    label = `${b}B`;
    m.isFreeHit = false;
  } else if (extraType === 'legBye') {
    const lb = Math.max(1, extraRuns || runsOffBat);
    m.extras.legByes += lb;
    m.legalBalls += 1;
    m.ballsFaced += 1;
    totalAdded = lb;
    label = `${lb}Lb`;
    m.isFreeHit = false;
  } else {
    m.legalBalls += 1;
    m.ballsFaced += 1;
    totalAdded = isWicket ? 0 : runsOffBat;
    m.isFreeHit = false;
    if (isWicket) {
      m.wickets += 1;
      label = 'W';
      m.dismissals.push({
        type: wicketType,
        bowler: bowlerName,
        over: formatOvers(m.legalBalls),
        runsAtFall: m.runs,
      });
    } else {
      if (runsOffBat === 4) m.fours += 1;
      if (runsOffBat === 6) m.sixes += 1;
      label = String(runsOffBat);
    }
  }

  m.runs += totalAdded;
  m.lastBalls.push(label);
  if (m.lastBalls.length > 12) m.lastBalls.shift();

  m.currentOverBalls.push(label);
  if (m.legalBalls > 0 && m.legalBalls % 6 === 0 && !['wide', 'noBall'].includes(extraType)) {
    m.currentOverBalls = [];
  }

  const record = {
    label,
    runs: totalAdded,
    runsOffBat,
    extraType,
    isWicket,
    wicketType,
    speedKmh: Number(speedKmh.toFixed(1)),
    shotName,
    timing,
    deliveryType,
    bowlerName,
    over: formatOvers(m.legalBalls),
  };
  m.lastDelivery = record;
  m.shotLog.push(record);

  if (
    !isWicket &&
    runsOffBat > 0 &&
    (!m.bestShot || runsOffBat > m.bestShot.runsOffBat || (runsOffBat === m.bestShot.runsOffBat && speedKmh > m.bestShot.speedKmh))
  ) {
    m.bestShot = record;
  }

  if (m.mode !== 'practice') {
    if (m.target !== null && m.runs >= m.target) {
      m.isMatchOver = true;
      m.resultText = `${m.teamName} WON! TARGET ${m.target} CHASED (${m.wickets} WICKETS LOST)`;
    } else if (m.wickets >= m.maxWickets) {
      m.isMatchOver = true;
      m.resultText =
        m.target !== null
          ? `ALL OUT — SHORT BY ${Math.max(1, m.target - m.runs)} RUNS`
          : `INNINGS COMPLETE — ALL OUT FOR ${m.runs}`;
    } else if (m.legalBalls >= m.totalOvers * 6) {
      m.isMatchOver = true;
      m.resultText =
        m.target !== null
          ? m.runs >= m.target
            ? `${m.teamName} WON!`
            : `INNINGS OVER — SHORT BY ${Math.max(1, m.target - m.runs)} RUNS`
          : `INNINGS COMPLETE — ${m.runs}/${m.wickets} IN ${m.totalOvers}.0 OVERS`;
    }
  }

  m.updatedAt = Date.now();
  room.lastActivity = Date.now();
  return m;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms.entries()) {
    if (!room.tvSocketId && !room.phoneSocketId && now - room.lastActivity > ROOM_TTL_MS) {
      rooms.delete(id);
    }
  }
}, 60 * 1000 * 10);

// ---------------------------------------------------------------------------
// REST Endpoints
// ---------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'motion-cricket-3d',
    activeRooms: rooms.size,
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.post('/api/room/create', (_req, res) => {
  const roomId = generateRoomId();
  const room = getOrCreateRoom(roomId);
  res.json({ roomId: room.roomId });
});

app.get('/api/room/:roomId/qr', async (req, res) => {
  try {
    const cleanId = String(req.params.roomId || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!cleanId) return res.status(400).json({ error: 'Invalid room ID' });

    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').toString().split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).toString().split(',')[0].trim();
    const pairingUrl = `${proto}://${host}/phone.html?room=${encodeURIComponent(cleanId)}`;
    const qrDataUrl = await QRCode.toDataURL(pairingUrl, {
      width: 320,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#050814', light: '#FFFFFF' },
    });
    res.json({ roomId: cleanId, pairingUrl, qrDataUrl });
  } catch (err) {
    console.error('QR generation error:', err.message);
    res.status(500).json({ error: 'Could not generate QR code' });
  }
});

// Fallback routes for both nested and flat GitHub uploads
app.get('/phone', (_req, res) => {
  const f = resolveFile('public/phone.html', 'phone.html');
  if (f) return res.sendFile(f);
  res.status(404).send('phone.html not found');
});

app.get('/phone.html', (_req, res) => {
  const f = resolveFile('public/phone.html', 'phone.html');
  if (f) return res.sendFile(f);
  res.status(404).send('phone.html not found');
});

app.get('/', (_req, res) => {
  const f = resolveFile('public/index.html', 'index.html');
  if (f) return res.sendFile(f);
  res.status(404).send('index.html not found');
});

// Fallback for /css/:file and /js/:file in case uploaded flat
app.get('/css/:file', (req, res) => {
  const safe = path.basename(req.params.file);
  const f = resolveFile(`public/css/${safe}`, `public/${safe}`, `css/${safe}`, safe);
  if (f) return res.sendFile(f);
  res.status(404).end();
});

app.get('/js/:file', (req, res) => {
  const safe = path.basename(req.params.file);
  const f = resolveFile(`public/js/${safe}`, `public/${safe}`, `js/${safe}`, safe);
  if (f) return res.sendFile(f);
  res.status(404).end();
});

// ---------------------------------------------------------------------------
// Socket.IO Real-Time Relay & Authoritative State
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  socket.data.role = null;
  socket.data.roomId = null;

  socket.on('tv:join', (payload = {}, ack) => {
    const requestedId = payload.roomId || generateRoomId();
    const room = getOrCreateRoom(requestedId);
    if (!room) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid room ID' });
      return;
    }

    if (room.tvSocketId && room.tvSocketId !== socket.id) {
      io.to(room.tvSocketId).emit('room:replaced', { role: 'tv' });
    }
    room.tvSocketId = socket.id;
    room.lastActivity = Date.now();
    socket.data.role = 'tv';
    socket.data.roomId = room.roomId;
    socket.join(room.roomId);

    const snapshot = serializeRoom(room);
    if (typeof ack === 'function') ack({ ok: true, ...snapshot });
    io.to(room.roomId).emit('room:status', snapshot);
  });

  socket.on('phone:join', (payload = {}, ack) => {
    const cleanId = String(payload.roomId || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!cleanId) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Please enter a valid 6-character room code.' });
      return;
    }
    const room = rooms.get(cleanId);
    if (!room) {
      if (typeof ack === 'function') {
        ack({ ok: false, error: `Room "${cleanId}" not found. Check the TV screen and scan the QR code again.` });
      }
      return;
    }

    if (room.phoneSocketId && room.phoneSocketId !== socket.id) {
      io.to(room.phoneSocketId).emit('room:replaced', { role: 'phone' });
    }
    room.phoneSocketId = socket.id;
    room.lastActivity = Date.now();
    room.phoneInfo = {
      calibrated: false,
      handedness: payload.handedness === 'left' ? 'left' : room.match.handedness,
      sensorMode: payload.sensorMode || 'checking',
      deviceLabel: String(payload.deviceLabel || 'Smartphone').slice(0, 40),
    };
    socket.data.role = 'phone';
    socket.data.roomId = room.roomId;
    socket.join(room.roomId);

    const snapshot = serializeRoom(room);
    if (typeof ack === 'function') ack({ ok: true, ...snapshot });
    io.to(room.roomId).emit('room:status', snapshot);
    if (room.tvSocketId) {
      io.to(room.tvSocketId).emit('phone:connected', {
        roomId: room.roomId,
        phoneInfo: room.phoneInfo,
      });
    }
  });

  socket.on('phone:orientation', (data = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.phoneSocketId !== socket.id || !room.tvSocketId) return;
    const now = Date.now();
    if (now - room.lastMotionTs < 24) return;
    room.lastMotionTs = now;
    room.lastActivity = now;

    io.to(room.tvSocketId).emit('controller:orientation', {
      alpha: Number(data.alpha) || 0,
      beta: Number(data.beta) || 0,
      gamma: Number(data.gamma) || 0,
      roll: Number(data.roll) || 0,
      pitch: Number(data.pitch) || 0,
      yaw: Number(data.yaw) || 0,
      handedness: data.handedness === 'left' ? 'left' : 'right',
      ts: now,
    });
  });

  socket.on('phone:swing', (data = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.phoneSocketId !== socket.id || !room.tvSocketId) return;
    room.lastActivity = Date.now();

    io.to(room.tvSocketId).emit('controller:swing', {
      vx: Number(data.vx) || 0,
      vy: Number(data.vy) || 0,
      vz: Number(data.vz) || 0,
      power: Math.max(0.1, Math.min(1.5, Number(data.power) || 0.7)),
      angleDeg: Number(data.angleDeg) || 0,
      loftIntent: Math.max(-0.5, Math.min(1.2, Number(data.loftIntent) || 0.15)),
      direction: String(data.direction || 'straight').slice(0, 24),
      alpha: Number(data.alpha) || 0,
      beta: Number(data.beta) || 0,
      gamma: Number(data.gamma) || 0,
      source: data.source === 'touch' ? 'touch' : 'motion',
      handedness: data.handedness === 'left' ? 'left' : 'right',
      ts: Date.now(),
    });
  });

  socket.on('phone:calibration', (data = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.phoneSocketId !== socket.id) return;
    room.phoneInfo.calibrated = Boolean(data.calibrated);
    room.phoneInfo.sensorMode = String(data.sensorMode || room.phoneInfo.sensorMode).slice(0, 24);
    if (data.handedness === 'left' || data.handedness === 'right') {
      room.phoneInfo.handedness = data.handedness;
    }
    room.lastActivity = Date.now();
    if (room.tvSocketId) {
      io.to(room.tvSocketId).emit('controller:calibration', { ...data, phoneInfo: room.phoneInfo });
    }
  });

  socket.on('phone:heartbeat', (ack) => {
    const room = rooms.get(socket.data.roomId);
    if (room) room.lastActivity = Date.now();
    if (typeof ack === 'function') ack({ ok: true, ts: Date.now() });
  });

  socket.on('match:start', (config = {}, ack) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.tvSocketId !== socket.id) return;
    room.match = createInitialMatchState(config);
    room.lastActivity = Date.now();
    const snapshot = serializeRoom(room);
    io.to(room.roomId).emit('match:state', snapshot);
    if (typeof ack === 'function') ack({ ok: true, ...snapshot });
  });

  socket.on('match:outcome', (payload = {}, ack) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.tvSocketId !== socket.id) return;
    applyDeliveryOutcome(room, payload);
    const snapshot = serializeRoom(room);
    io.to(room.roomId).emit('match:state', snapshot);
    if (room.phoneSocketId) {
      io.to(room.phoneSocketId).emit('controller:feedback', {
        label: room.match.lastDelivery?.label || '0',
        shotName: room.match.lastDelivery?.shotName || '',
        timing: room.match.lastDelivery?.timing || '',
        speedKmh: room.match.lastDelivery?.speedKmh || 0,
        isWicket: Boolean(room.match.lastDelivery?.isWicket),
        runs: room.match.lastDelivery?.runs || 0,
        runsTotal: room.match.runs,
        wickets: room.match.wickets,
        oversText: snapshot.match.stats.oversText,
      });
    }
    if (typeof ack === 'function') ack({ ok: true, ...snapshot });
  });

  socket.on('tv:feedback', (data = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.tvSocketId !== socket.id || !room.phoneSocketId) return;
    io.to(room.phoneSocketId).emit('controller:feedback', data);
  });

  socket.on('tv:settings', (settings = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.tvSocketId !== socket.id) return;
    if (settings.handedness === 'left' || settings.handedness === 'right') {
      room.match.handedness = settings.handedness;
      room.phoneInfo.handedness = settings.handedness;
    }
    if (room.phoneSocketId) {
      io.to(room.phoneSocketId).emit('controller:settings', settings);
    }
  });

  socket.on('tv:request_recalibrate', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.tvSocketId !== socket.id || !room.phoneSocketId) return;
    io.to(room.phoneSocketId).emit('controller:recalibrate');
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    if (room.tvSocketId === socket.id) room.tvSocketId = null;
    if (room.phoneSocketId === socket.id) {
      room.phoneSocketId = null;
      room.phoneInfo.calibrated = false;
      if (room.tvSocketId) {
        io.to(room.tvSocketId).emit('phone:disconnected', { roomId: room.roomId });
      }
    }
    room.lastActivity = Date.now();
    io.to(room.roomId).emit('room:status', serializeRoom(room));
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  🏏 MOTION CRICKET 3D server running at http://localhost:${PORT}`);
  console.log(`  📱 Phone controller route: http://localhost:${PORT}/phone.html`);
  console.log(`  ✨ Made by Siddharth Sadhwani\n`);
});
