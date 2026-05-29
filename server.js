const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ─── In-Memory Store ────────────────────────────────────────────────────────
const rooms = {}; // roomCode → RoomState

// ─── Helpers ────────────────────────────────────────────────────────────────
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function buildDeck() {
  const suits = ['Hearts', 'Diamonds', 'Clubs', 'Spades'];
  const ranks = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const deck = [];
  for (const suit of suits)
    for (const rank of ranks)
      deck.push({ suit, rank });
  return deck;
}

function shuffle(deck) {
  const d = [...deck];
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

const RANK_ORDER = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
function rankValue(rank) { return RANK_ORDER.indexOf(rank); }

// ─── Room State Factory ──────────────────────────────────────────────────────
function createRoom(hostId, hostNickname) {
  const code = generateRoomCode();
  return {
    code,
    hostId,
    players: [{
      id: hostId,
      nickname: hostNickname || 'Player 1',
      seat: 1,          // seats 1-4
      theme: 'Red',
      hand: [],
      connected: true
    }],
    state: 'lobby',     // lobby | waiting_trump | waiting_cut | playing | round_over | game_over
    // Round state
    deck: [],
    trump: null,
    trumpCallerId: null,
    trumpCallerSeat: null,
    currentTrickLeaderSeat: null,
    currentTrick: [],   // [{seat, card}]
    tricks: { A: [], B: [] },
    doubleNext: false,
    scores: { A: 10, B: 10 },
    roundNumber: 0,
    drawPending: false,
  };
}

function getRoom(code) { return rooms[code] || null; }

function teamOfSeat(seat) { return (seat === 1 || seat === 3) ? 'A' : 'B'; }

function getPlayerBySeat(room, seat) {
  return room.players.find(p => p.seat === seat);
}

function getNextSeat(seat) { return (seat % 4) + 1; }

// Right of seat = seat - 1 (wrapping), left = seat + 1 (wrapping)
function rightOfSeat(seat) { return seat === 1 ? 4 : seat - 1; }
function leftOfSeat(seat) { return (seat % 4) + 1; }

// Broadcast full sanitized state to all players in room
function broadcastState(room) {
  for (const player of room.players) {
    const view = buildPlayerView(room, player.id);
    io.to(player.id).emit('gameState', view);
  }
}

// Build player-specific view (hide other hands)
function buildPlayerView(room, playerId) {
  const me = room.players.find(p => p.id === playerId);
  return {
    code: room.code,
    state: room.state,
    hostId: room.hostId,
    scores: room.scores,
    trump: room.trump,
    trumpCallerId: room.trumpCallerId,
    doubleNext: room.doubleNext,
    roundNumber: room.roundNumber,
    currentTrick: room.currentTrick,
    tricks: {
      A: room.tricks.A.length,
      B: room.tricks.B.length,
      lastTrick: room.lastTrick || null,
      lastTrickOpened: room.lastTrickOpened || false,
    },
    currentTrickLeaderSeat: room.currentTrickLeaderSeat,
    players: room.players.map(p => ({
      id: p.id,
      nickname: p.nickname,
      seat: p.seat,
      theme: p.theme,
      connected: p.connected,
      handCount: p.hand.length,
      isMe: p.id === playerId,
      hand: p.id === playerId ? p.hand : [],
    })),
    myId: playerId,
    mySeat: me?.seat,
    myTeam: me ? teamOfSeat(me.seat) : null,
  };
}

// ─── Game Logic ──────────────────────────────────────────────────────────────

function startRound(room) {
  room.state = 'waiting_trump';
  room.trump = null;
  room.currentTrick = [];
  room.tricks = { A: [], B: [] };
  room.lastTrick = null;
  room.lastTrickOpened = false;
  room.currentTrickLeaderSeat = null;
  room.roundNumber = (room.roundNumber || 0) + 1;

  // Determine trump caller
  if (room.roundNumber === 1 || !room.trumpCallerSeat) {
    room.trumpCallerSeat = Math.ceil(Math.random() * 4);
  } else {
    // Rotate to RIGHT of previous caller
    room.trumpCallerSeat = rightOfSeat(room.trumpCallerSeat);
  }

  const caller = getPlayerBySeat(room, room.trumpCallerSeat);
  if (!caller) return;
  room.trumpCallerId = caller.id;

  // Deal first 4 cards to trump caller
  room.deck = shuffle(buildDeck());
  caller.hand = room.deck.splice(0, 4);
  // Clear other hands
  for (const p of room.players) {
    if (p.id !== caller.id) p.hand = [];
  }

  // Check invalid first hand
  const powerCards = ['10', 'J', 'Q', 'K', 'A'];
  const hasPower = caller.hand.some(c => powerCards.includes(c.rank));

  if (!hasPower) {
    // Reveal and reshuffle
    room.state = 'invalid_hand';
    broadcastState(room);
    setTimeout(() => {
      room.roundNumber--; // don't count this round
      startRound(room);
    }, 5500);
    return;
  }

  broadcastState(room);
}

function selectTrump(room, suit) {
  room.trump = suit;
  room.state = 'waiting_cut';
  broadcastState(room);
}

function cutDeck(room, docut, cutIndex) {
  if (docut && cutIndex !== undefined) {
    // Minimum 7 cards on each side; deck currently has 28 cards remaining
    const min = 7, max = room.deck.length - 7;
    const idx = Math.max(min, Math.min(max, cutIndex));
    const top = room.deck.slice(0, idx);
    const bottom = room.deck.slice(idx);
    room.deck = [...bottom, ...top];
  }
  // Deal remaining 7 cards each (28 cards for 4 players)
  for (const p of room.players) {
    if (p.seat !== room.trumpCallerSeat) {
      p.hand = room.deck.splice(0, 8);
    } else {
      // Trump caller already has 4, gets 4 more
      p.hand = [...p.hand, ...room.deck.splice(0, 4)];
    }
  }
  room.state = 'playing';
  room.currentTrickLeaderSeat = room.trumpCallerSeat;
  broadcastState(room);
}

function getLegalCards(room, player) {
  if (!room.currentTrick.length) return player.hand; // Leader: play anything

  const leadSuit = room.currentTrick[0].card.suit;
  const hasSuit = player.hand.some(c => c.suit === leadSuit);
  if (hasSuit) return player.hand.filter(c => c.suit === leadSuit);
  return player.hand; // No lead suit: play anything
}

function playCard(room, playerId, card) {
  const player = room.players.find(p => p.id === playerId);
  if (!player) return { error: 'Not in room' };
  if (room.state !== 'playing') return { error: 'Not playing' };

  // Check it's this player's turn
  const expectedSeat = trickTurnSeat(room);
  if (player.seat !== expectedSeat) return { error: 'Not your turn' };

  // Check legal
  const legal = getLegalCards(room, player);
  const isLegal = legal.some(c => c.suit === card.suit && c.rank === card.rank);
  if (!isLegal) return { error: 'Illegal card' };

  // Remove from hand
  player.hand = player.hand.filter(c => !(c.suit === card.suit && c.rank === card.rank));

  // Add to trick
  room.currentTrick.push({ seat: player.seat, playerId: player.id, card });

  if (room.currentTrick.length === 4) {
    // Resolve trick
    resolveTrick(room);
  } else {
    broadcastState(room);
  }
  return { ok: true };
}

function trickTurnSeat(room) {
  if (!room.currentTrick.length) return room.currentTrickLeaderSeat;
  const played = room.currentTrick.map(t => t.seat);
  let seat = room.currentTrickLeaderSeat;
  for (let i = 0; i < 4; i++) {
    if (!played.includes(seat)) return seat;
    seat = getNextSeat(seat);
  }
  return null;
}

function resolveTrick(room) {
  const trick = room.currentTrick;
  const leadSuit = trick[0].card.suit;
  const trump = room.trump;

  let winnerEntry = trick[0];
  for (const entry of trick.slice(1)) {
    const c = entry.card;
    const w = winnerEntry.card;
    const cTrump = c.suit === trump;
    const wTrump = w.suit === trump;

    if (cTrump && !wTrump) { winnerEntry = entry; continue; }
    if (!cTrump && wTrump) continue;
    if (cTrump && wTrump) {
      if (rankValue(c.rank) > rankValue(w.rank)) winnerEntry = entry;
      continue;
    }
    // Both non-trump
    if (c.suit === leadSuit && w.suit !== leadSuit) { winnerEntry = entry; continue; }
    if (c.suit !== leadSuit) continue;
    if (rankValue(c.rank) > rankValue(w.rank)) winnerEntry = entry;
  }

  const winnerTeam = teamOfSeat(winnerEntry.seat);
  room.tricks[winnerTeam].push([...trick]);
  room.lastTrick = [...trick];
  room.lastTrickOpened = false;
  room.currentTrick = [];
  room.currentTrickLeaderSeat = winnerEntry.seat;

  // Check if round over
  const totalTricks = room.tricks.A.length + room.tricks.B.length;
  if (totalTricks === 8) {
    setTimeout(() => endRound(room), 1500);
  } else {
    broadcastState(room);
  }
}

function endRound(room) {
  const tA = room.tricks.A.length;
  const tB = room.tricks.B.length;
  const callerTeam = teamOfSeat(room.trumpCallerSeat);
  const opponentTeam = callerTeam === 'A' ? 'B' : 'A';

  room.state = 'round_over';

  if (tA === 4 && tB === 4) {
    // Draw
    room.drawPending = true;
    room.roundResult = { type: 'draw', tA, tB };
    room.scores.A = room.scores.A; // no change yet
    room.scores.B = room.scores.B;
  } else {
    const callerWon = (callerTeam === 'A' ? tA : tB) >= 5;
    if (room.drawPending) {
      // Previous draw: loser of this round loses 2 regardless of caller
      const loser = tA < tB ? 'A' : 'B';
      room.scores[loser] -= 2;
      room.drawPending = false;
      room.roundResult = { type: 'after_draw', tA, tB, loser };
    } else if (callerWon) {
      room.scores[opponentTeam] -= 1;
      room.roundResult = { type: 'caller_wins', tA, tB, callerTeam, opponentTeam };
    } else {
      room.scores[callerTeam] -= 2;
      room.roundResult = { type: 'caller_loses', tA, tB, callerTeam, opponentTeam };
    }
  }

  // Check game over
  if (room.scores.A <= 0 || room.scores.B <= 0) {
    room.state = 'game_over';
    room.winner = room.scores.A <= 0 ? 'B' : 'A';
  }

  broadcastState(room);
}

// ─── Socket.IO Events ────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  const sid = socket.id;

  // Create room
  socket.on('createRoom', ({ nickname }, cb) => {
    const room = createRoom(sid, nickname || 'Host');
    rooms[room.code] = room;
    socket.join(room.code);
    cb({ ok: true, code: room.code });
    broadcastState(room);
  });

  // Join room
  socket.on('joinRoom', ({ code, nickname }, cb) => {
    const room = getRoom(code.toUpperCase());
    if (!room) return cb({ error: 'Room not found' });
    if (room.state !== 'lobby') return cb({ error: 'Game already in progress' });
    if (room.players.length >= 4) return cb({ error: 'Room is full' });
    if (room.players.find(p => p.id === sid)) return cb({ error: 'Already in room' });

    const takenSeats = room.players.map(p => p.seat);
    const seat = [1, 2, 3, 4].find(s => !takenSeats.includes(s));

    room.players.push({
      id: sid,
      nickname: nickname || `Player ${seat}`,
      seat,
      theme: 'Blue',
      hand: [],
      connected: true
    });

    socket.join(room.code);
    cb({ ok: true, code: room.code });
    broadcastState(room);
  });

  // Update nickname
  socket.on('setNickname', ({ nickname }) => {
    for (const room of Object.values(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (p) { p.nickname = nickname; broadcastState(room); break; }
    }
  });

  // Update theme
  socket.on('setTheme', ({ theme }) => {
    for (const room of Object.values(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (p) { p.theme = theme; broadcastState(room); break; }
    }
  });

  // Kick player (host only)
  socket.on('kickPlayer', ({ targetId }) => {
    for (const room of Object.values(rooms)) {
      if (room.hostId !== sid) continue;
      const idx = room.players.findIndex(p => p.id === targetId);
      if (idx === -1) continue;
      room.players.splice(idx, 1);
      io.to(targetId).emit('kicked');
      broadcastState(room);
      break;
    }
  });

  // Start game (host only)
  socket.on('startGame', (_, cb) => {
    for (const room of Object.values(rooms)) {
      if (room.hostId !== sid) continue;
      if (room.players.length !== 4) return cb?.({ error: 'Need 4 players' });
      startRound(room);
      return;
    }
    cb?.({ error: 'Not host' });
  });

  // Select trump
  socket.on('selectTrump', ({ suit }) => {
    for (const room of Object.values(rooms)) {
      if (room.trumpCallerId !== sid) continue;
      if (room.state !== 'waiting_trump') continue;
      selectTrump(room, suit);
      break;
    }
  });

  // Cut deck
  socket.on('cutDeck', ({ cut, cutIndex }) => {
    for (const room of Object.values(rooms)) {
      // Cutter = teammate of trump caller (opposite seat: +2 wrapping)
      const caller = getPlayerBySeat(room, room.trumpCallerSeat);
      if (!caller) continue;
      const cutterSeat = room.trumpCallerSeat <= 2 ? room.trumpCallerSeat + 2 : room.trumpCallerSeat - 2;
      const cutter = getPlayerBySeat(room, cutterSeat);
      if (!cutter || cutter.id !== sid) continue;
      if (room.state !== 'waiting_cut') continue;
      cutDeck(room, cut, cutIndex);
      break;
    }
  });

  // Play card
  socket.on('playCard', ({ card }, cb) => {
    for (const room of Object.values(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (!p) continue;
      const result = playCard(room, sid, card);
      cb?.(result);
      return;
    }
    cb?.({ error: 'Not in a room' });
  });

  // View last trick
  socket.on('viewLastTrick', () => {
    for (const room of Object.values(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (!p) continue;
      room.lastTrickOpened = true;
      broadcastState(room);
      break;
    }
  });

  // Close last trick
  socket.on('closeLastTrick', () => {
    for (const room of Object.values(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (!p) continue;
      room.lastTrickOpened = false;
      broadcastState(room);
      break;
    }
  });

  // Next round (host triggers after seeing round result)
  socket.on('nextRound', () => {
    for (const room of Object.values(rooms)) {
      if (room.hostId !== sid) continue;
      if (room.state !== 'round_over') continue;
      if (room.state === 'game_over') continue;
      startRound(room);
      break;
    }
  });

  // Swap seats (post-game, both must agree)
  socket.on('requestSeatSwap', ({ withPlayerId }) => {
    for (const room of Object.values(rooms)) {
      const me = room.players.find(p => p.id === sid);
      const them = room.players.find(p => p.id === withPlayerId);
      if (!me || !them) continue;
      if (!room.swapRequests) room.swapRequests = {};
      const key = [sid, withPlayerId].sort().join(':');
      if (room.swapRequests[key]) {
        // Both agreed
        const tmp = me.seat;
        me.seat = them.seat;
        them.seat = tmp;
        delete room.swapRequests[key];
        broadcastState(room);
      } else {
        room.swapRequests[key] = sid;
        io.to(withPlayerId).emit('seatSwapRequest', { fromId: sid, fromName: me.nickname });
      }
      break;
    }
  });

  // Disconnect
  socket.on('disconnect', () => {
    for (const [code, room] of Object.entries(rooms)) {
      const p = room.players.find(p => p.id === sid);
      if (!p) continue;
      // Close room - everyone back to lobby
      io.to(code).emit('roomClosed', { reason: `${p.nickname} disconnected` });
      delete rooms[code];
      break;
    }
  });
});

// Health check
app.get('/', (_, res) => res.json({ status: 'OMI server running' }));

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`OMI server on port ${PORT}`));
