// C:\Me\me-inelect-chat-service\server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());

// Création du serveur HTTP et de l'instance Socket.io
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: [
      "http://localhost:5173",
      "https://me-inelect-online.onrender.com",
      "https://www.me-inelect-online.cm",
      "https://me-inelect-online.cm"
    ],
    methods: ["GET", "POST"]
  }
});

// Point de contrôle pour Render (Health check)
app.get('/', (req, res) => {
  res.send('Serveur de messagerie ME INELECT opérationnel 🚀');
});

// Gestion des connexions WebSocket
io.on('connection', (socket) => {
  console.log(`🟢 Un employé s'est connecté : ${socket.id}`);

  // Rejoindre une salle spécifique (ex: "direction", "support", "russie")
  socket.on('join_room', (data) => {
    socket.join(data.room);
    console.log(`Utilisateur ${data.username} a rejoint la salle : ${data.room}`);
  });

  // Réception et diffusion d'un message
  socket.on('send_message', (data) => {
    // On envoie le message à tout le monde dans la même salle
    socket.to(data.room).emit('receive_message', data);
  });

  socket.on('disconnect', () => {
    console.log(`🔴 Un employé s'est déconnecté : ${socket.id}`);
  });

  socket.on('leave_room', (data) => {
  socket.leave(data.room);
  console.log(`${socket.id} a quitté la salle : ${data.room}`);
});
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`✅ Serveur de chat en écoute sur le port ${PORT}`);
});