// server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
app.use(cors());

// ==========================================
// CONFIGURATION POSTGRESQL (Neon)
// ==========================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Table des messages
pool.query(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id          bigserial PRIMARY KEY,
    room        varchar(100),
    sender      varchar(100) NOT NULL,
    recipient   varchar(100),
    message     text,
    attachment  jsonb,
    message_type varchar(20) DEFAULT 'text',
    created_at  timestamptz DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_chat_room ON chat_messages(room, created_at);
  CREATE INDEX IF NOT EXISTS idx_chat_dm ON chat_messages(sender, recipient, created_at);
`).catch(err => console.error('Erreur init DB:', err));

// ==========================================
// CONFIGURATION UPLOAD
// ==========================================
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB (augmenté pour vidéos)

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const uniqueId = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${uniqueId}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
});

// ==========================================
// ROUTES HTTP
// ==========================================
app.get('/', (req, res) => {
  res.send('Serveur de messagerie ME INELECT opérationnel 🚀');
});

app.post('/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Aucun fichier' });
  res.json({
    url: `${process.env.PUBLIC_URL || 'http://localhost:4000'}/uploads/${req.file.filename}`,
    filename: req.file.filename,
    originalName: req.file.originalname,
    mimetype: req.file.mimetype,
    size: req.file.size,
  });
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `Max ${MAX_FILE_SIZE / 1024 / 1024} MB` });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) return res.status(400).json({ error: err.message });
  next();
});

// ⭐ Récupérer l'historique d'une salle ou DM
app.get('/history/:type/:id', async (req, res) => {
  const { type, id } = req.params;
  const { username } = req.query;
  try {
    let query, params;
    if (type === 'room') {
      query = `SELECT * FROM chat_messages WHERE room = $1 ORDER BY created_at ASC LIMIT 200`;
      params = [id];
    } else {
      query = `SELECT * FROM chat_messages 
               WHERE (sender = $1 AND recipient = $2) 
                  OR (sender = $2 AND recipient = $1)
               ORDER BY created_at ASC LIMIT 200`;
      params = [username, id];
    }
    const result = await pool.query(query, params);
    res.json(result.rows.map(row => ({
      room: row.room,
      author: row.sender,
      to: row.recipient,
      message: row.message,
      time: new Date(row.created_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      attachment: row.attachment,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SOCKET.IO
// ==========================================
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'https://me-inelect-online.onrender.com',
      'https://www.me-inelect-online.cm',
      'https://me-inelect-online.cm',
    ],
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

const onlineUsers = new Map();
const activeCalls = new Map(); // userId → { peerId, room }
const activeGroupCalls = new Map(); // room → { participants: [usernames] }

io.on('connection', (socket) => {
  console.log(`🟢 Connecté : ${socket.id}`);

  // ⭐ Enregistrement utilisateur
  socket.on('register_user', (data) => {
    onlineUsers.set(socket.id, {
      socketId: socket.id,
      username: data.username,
      role: data.role || 'agent',
      service: data.service || null,
      isSuperuser: data.is_superuser || false,
    });
    io.emit('online_users', Array.from(onlineUsers.values()));
    console.log(`👤 ${data.username} (${data.role}) en ligne`);
  });

  // ⭐ Rejoindre une salle
  socket.on('join_room', (data) => {
    socket.join(`room:${data.room}`);
  });

  socket.on('leave_room', (data) => {
    socket.leave(`room:${data.room}`);
  });

  // ⭐ Message de salle (avec persistance)
  socket.on('send_room_message', async (data) => {
    try {
      await pool.query(
        `INSERT INTO chat_messages (room, sender, message, attachment) VALUES ($1, $2, $3, $4)`,
        [data.room, data.author, data.message, data.attachment || null]
      );
      socket.to(`room:${data.room}`).emit('receive_room_message', data);
    } catch (err) {
      console.error('Erreur save room message:', err);
      socket.emit('message_error', { error: 'Erreur sauvegarde message' });
    }
  });

  // ⭐ DM (avec persistance)
  socket.on('send_dm', async (data) => {
    try {
      await pool.query(
        `INSERT INTO chat_messages (sender, recipient, message, attachment) VALUES ($1, $2, $3, $4)`,
        [data.from, data.to, data.message, data.attachment || null]
      );

      let recipientSocket = null;
      for (const [socketId, user] of onlineUsers.entries()) {
        if (user.username === data.to) {
          recipientSocket = socketId;
          break;
        }
      }

      if (recipientSocket) {
        io.to(recipientSocket).emit('receive_dm', data);
      }
      socket.emit('dm_sent', data);
    } catch (err) {
      console.error('Erreur save DM:', err);
      socket.emit('dm_error', { error: 'Erreur sauvegarde DM' });
    }
  });

  // ⭐⭐⭐ WEBRTC SIGNALING ⭐⭐⭐
  // Appel vidéo : offer
  socket.on('call:offer', (data) => {
    const { to, offer, from } = data;
    let recipientSocket = null;
    for (const [socketId, user] of onlineUsers.entries()) {
      if (user.username === to) {
        recipientSocket = socketId;
        break;
      }
    }
    if (recipientSocket) {
      io.to(recipientSocket).emit('call:offer', { from, offer });
      activeCalls.set(from, { peerId: to, room: data.room });
    } else {
      socket.emit('call:error', { error: `${to} n'est pas en ligne` });
    }
  });

  // Réponse : answer
  socket.on('call:answer', (data) => {
    const { to, answer, from } = data;
    let recipientSocket = null;
    for (const [socketId, user] of onlineUsers.entries()) {
      if (user.username === to) {
        recipientSocket = socketId;
        break;
      }
    }
    if (recipientSocket) {
      io.to(recipientSocket).emit('call:answer', { from, answer });
    }
  });

  // ICE candidates
  socket.on('call:ice-candidate', (data) => {
    const { to, candidate, from } = data;
    let recipientSocket = null;
    for (const [socketId, user] of onlineUsers.entries()) {
      if (user.username === to) {
        recipientSocket = socketId;
        break;
      }
    }
    if (recipientSocket) {
      io.to(recipientSocket).emit('call:ice-candidate', { from, candidate });
    }
  });

  // Fin d'appel
  socket.on('call:end', (data) => {
    const { to, from } = data;
    let recipientSocket = null;
    for (const [socketId, user] of onlineUsers.entries()) {
      if (user.username === to) {
        recipientSocket = socketId;
        break;
      }
    }
    if (recipientSocket) {
      io.to(recipientSocket).emit('call:end', { from });
    }
    activeCalls.delete(from);
  });

  // ⭐⭐⭐ GROUP CALL (mesh) ⭐⭐⭐
  socket.on('group_call:join', (data) => {
    const { room, username } = data;

    if (!activeGroupCalls.has(room)) {
      activeGroupCalls.set(room, { participants: [] });
    }
    const call = activeGroupCalls.get(room);

    if (!call.participants.includes(username)) {
      call.participants.push(username);
    }

    // Notifier les autres participants
    call.participants.forEach(p => {
      if (p === username) return;
      let socketId = null;
      for (const [sid, u] of onlineUsers.entries()) {
        if (u.username === p) { socketId = sid; break; }
      }
      if (socketId) {
        io.to(socketId).emit('group_call:participant_joined', { room, username });
      }
    });

    // Envoyer la liste complète au nouveau
    socket.emit('group_call:participants', {
      room,
      participants: call.participants.filter(p => p !== username),
    });

    socket.join(`groupcall:${room}`);
    console.log(`👥 ${username} a rejoint l'appel de groupe ${room} (${call.participants.length})`);
  });

  socket.on('group_call:leave', (data) => {
    const { room, username } = data;
    if (!activeGroupCalls.has(room)) return;
    const call = activeGroupCalls.get(room);
    call.participants = call.participants.filter(p => p !== username);

    call.participants.forEach(p => {
      let socketId = null;
      for (const [sid, u] of onlineUsers.entries()) {
        if (u.username === p) { socketId = sid; break; }
      }
      if (socketId) {
        io.to(socketId).emit('group_call:participant_left', { room, username });
      }
    });

    if (call.participants.length === 0) {
      activeGroupCalls.delete(room);
    }
    socket.leave(`groupcall:${room}`);
  });

  socket.on('group_call:offer', (data) => {
    const { to, from, offer, room } = data;
    let socketId = null;
    for (const [sid, u] of onlineUsers.entries()) {
      if (u.username === to) { socketId = sid; break; }
    }
    if (socketId) {
      io.to(socketId).emit('group_call:offer', { from, offer, room });
    }
  });

  socket.on('group_call:answer', (data) => {
    const { to, from, answer, room } = data;
    let socketId = null;
    for (const [sid, u] of onlineUsers.entries()) {
      if (u.username === to) { socketId = sid; break; }
    }
    if (socketId) {
      io.to(socketId).emit('group_call:answer', { from, answer, room });
    }
  });

  socket.on('group_call:ice', (data) => {
    const { to, from, candidate, room } = data;
    let socketId = null;
    for (const [sid, u] of onlineUsers.entries()) {
      if (u.username === to) { socketId = sid; break; }
    }
    if (socketId) {
      io.to(socketId).emit('group_call:ice', { from, candidate, room });
    }
  });  

  socket.on('disconnect', () => {
    const user = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    io.emit('online_users', Array.from(onlineUsers.values()));
    console.log(`🔴 Déconnecté : ${user?.username || socket.id}`);
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`✅ Serveur de chat en écoute sur le port ${PORT}`);
});