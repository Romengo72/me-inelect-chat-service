// server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(cors());

// ==========================================
// CONFIGURATION UPLOAD
// ==========================================
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

const ALLOWED_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/quicktime',
  'application/pdf', 'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
];

const MAX_FILE_SIZE = 50 * 1024 * 1024;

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
  fileFilter: (req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(new Error(`Type non autorisé : ${file.mimetype}`));
  },
});

// ==========================================
// STOCKAGE EN MÉMOIRE DES UTILISATEURS CONNECTÉS
// ==========================================
// structure : { socketId: { username, role, poste, service } }
const onlineUsers = new Map();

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

// ⭐ Récupérer la liste des utilisateurs en ligne
app.get('/users-online', (req, res) => {
  const users = Array.from(onlineUsers.values());
  res.json(users);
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

io.on('connection', (socket) => {
  console.log(`🟢 Connecté : ${socket.id}`);

  // ⭐ Enregistrement de l'utilisateur avec ses infos
  socket.on('register_user', (data) => {
    onlineUsers.set(socket.id, {
      socketId: socket.id,
      username: data.username,
      role: data.role || 'agent',
      poste: data.poste || null,
      service: data.service || null,
      isSuperuser: data.is_superuser || false,
      isStaff: data.is_staff || false,
    });
    // Diffuser la liste des connectés à tout le monde
    io.emit('online_users', Array.from(onlineUsers.values()));
    console.log(`👤 ${data.username} (${data.role}) en ligne`);
  });

  // ⭐ Rejoindre une salle (publique ou privée)
  socket.on('join_room', (data) => {
    socket.join(`room:${data.room}`);
    console.log(`${data.username} a rejoint la salle ${data.room}`);
  });

  socket.on('leave_room', (data) => {
    socket.leave(`room:${data.room}`);
    console.log(`${data.username} a quitté la salle ${data.room}`);
  });

  // ⭐ Message dans une salle
  socket.on('send_room_message', (data) => {
    socket.to(`room:${data.room}`).emit('receive_room_message', data);
  });

  // ⭐⭐⭐ MESSAGERIE DIRECTE (DM) ⭐⭐⭐
  socket.on('send_dm', (data) => {
    // data: { from, to, message, time, attachment }
    // Trouver le socket du destinataire
    let recipientSocket = null;
    for (const [socketId, user] of onlineUsers.entries()) {
      if (user.username === data.to) {
        recipientSocket = socketId;
        break;
      }
    }

    if (recipientSocket) {
      // Envoyer au destinataire
      io.to(recipientSocket).emit('receive_dm', data);
      // Confirmer à l'expéditeur
      socket.emit('dm_sent', data);
      console.log(`💬 DM ${data.from} → ${data.to}`);
    } else {
      // Destinataire hors ligne
      socket.emit('dm_error', {
        error: `${data.to} n'est pas en ligne actuellement`,
        to: data.to,
      });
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