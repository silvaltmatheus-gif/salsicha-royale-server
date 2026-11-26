
const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Salsicha Royale 3D - Servidor Online!");
});

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const rooms = new Map();
const waitingPlayers = [];

function createRoom() {
  const id = "sala-" + Math.random().toString(36).slice(2, 9);

  rooms.set(id, {
    players: new Map()
  });

  return id;
}

function findRoom() {
  for (const [id, room] of rooms) {
    if (room.players.size < MAX_PLAYERS) {
      return id;
    }
  }

  return createRoom();
}

function joinMatch(socket) {
  const roomId = findRoom();
  const room = rooms.get(roomId);

  const player = {
    id: socket.id,
    x: 0,
    y: 0,
    z: 0,
    rotation: 0,
    health: 100
  };

  room.players.set(socket.id, player);
  socket.join(roomId);
  socket.data.roomId = roomId;

  socket.emit("matchFound", {
    roomId,
    playerId: socket.id,
    players: Array.from(room.players.values()),
    maxPlayers: MAX_PLAYERS
  });

  socket.to(roomId).emit("playerJoined", player);

  io.to(roomId).emit("roomUpdate", {
    count: room.players.size,
    maxPlayers: MAX_PLAYERS
  });
}

io.on("connection", (socket) => {
  console.log("Jogador conectado:", socket.id);

  socket.emit("serverMessage", "Conectado ao Salsicha Royale!");

  joinMatch(socket);

  socket.on("playerMove", (data) => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);

    if (!room || !room.players.has(socket.id)) return;
    if (!data || typeof data !== "object") return;

    const player = room.players.get(socket.id);

    const validNumber = (value) =>
      typeof value === "number" && Number.isFinite(value);

    if (
      validNumber(data.x) &&
      validNumber(data.y) &&
      validNumber(data.z) &&
      validNumber(data.rotation)
    ) {
      player.x = Math.max(-10000, Math.min(10000, data.x));
      player.y = Math.max(-10000, Math.min(10000, data.y));
      player.z = Math.max(-10000, Math.min(10000, data.z));
      player.rotation = data.rotation;

      socket.to(roomId).emit("playerMoved", player);
    }
  });

  socket.on("disconnect", () => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);

    if (!room) return;

    room.players.delete(socket.id);

    socket.to(roomId).emit("playerLeft", socket.id);

    io.to(roomId).emit("roomUpdate", {
      count: room.players.size,
      maxPlayers: MAX_PLAYERS
    });

    if (room.players.size === 0) {
      rooms.delete(roomId);
    }

    console.log("Jogador desconectado:", socket.id);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Servidor iniciado na porta " + PORT);
});
