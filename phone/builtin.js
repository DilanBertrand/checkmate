// A small chess engine of this page's own, used only when Stockfish can't start.
// It speaks just enough UCI for app.js: uci, isready, ucinewgame, setoption UCI_Elo,
// "position startpos moves …" and "go movetime N". Alpha-beta search, captures searched
// to the end, material plus piece-square tables. Lower Elo settings search less deeply
// and pick among nearly-equal moves at random. It is far weaker than Stockfish: a
// stand-in so the game can go on. It uses chess.js 1.4.0's internal move functions
// (_moves, _makeMove, _undoMove), which are fast; the page pins that version.

const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
// From White's side, a8 first: the widely used "simplified evaluation function" tables.
const PST = {
  p: [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  n: [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30, -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
  b: [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
  r: [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
  q: [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20],
  k: [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20],
};
// chess.js move flags (BITS) and its 0x88 squares: index = row * 16 + file, row 0 = rank 8.
const EP = 8, KSIDE = 32, QSIDE = 64;
const MATE = 100000, STOP = Symbol("stop");
const sq64 = i => (i >> 4) * 8 + (i & 7);
const name = i => "abcdefgh"[i & 7] + (8 - (i >> 4));
const worth = (type, color, i) => VALUE[type] + PST[type][color === "w" ? sq64(i) : sq64(i) ^ 56];

// What a move gains for the side making it, in centipawns.
function gain(m) {
  const them = m.color === "w" ? "b" : "w";
  let d = worth(m.promotion || m.piece, m.color, m.to) - worth(m.piece, m.color, m.from);
  if (m.flags & EP) d += worth("p", them, m.color === "w" ? m.to + 16 : m.to - 16);
  else if (m.captured) d += worth(m.captured, them, m.to);
  if (m.flags & KSIDE) d += worth("r", m.color, m.to - 1) - worth("r", m.color, m.to + 1);
  if (m.flags & QSIDE) d += worth("r", m.color, m.to + 1) - worth("r", m.color, m.to - 2);
  return d;
}

function staticScore(c) {   // for the side to move
  let s = 0;
  for (let i = 0; i < 120; i++) {
    if (i & 0x88) { i += 7; continue; }
    const p = c._board[i];
    if (p) s += (p.color === "w" ? 1 : -1) * worth(p.type, p.color, i);
  }
  return c._turn === "w" ? s : -s;
}

// Captures of big pieces by small ones first, then promotions, then the rest.
function order(moves) {
  for (const m of moves) m.rank = (m.captured ? 10 * VALUE[m.captured] - VALUE[m.piece] + 1000 : 0) + (m.promotion ? 800 : 0);
  return moves.sort((a, b) => b.rank - a.rank);
}

function think(c, movetime, elo) {
  const start = performance.now();
  const deadline = start + Math.max(150, Math.min(movetime, 300 + elo));
  const maxDepth = elo < 800 ? 1 : elo < 1200 ? 2 : elo < 1600 ? 3 : 6;
  const slack = Math.max(0, (2000 - elo) / 5);   // centipawns within which a weaker setting picks at random
  let nodes = 0;
  const tick = () => { if ((++nodes & 255) === 0 && performance.now() > deadline) throw STOP; };

  function quiesce(alpha, beta, ev, qd) {
    tick();
    if (ev >= beta) return ev;
    if (ev > alpha) alpha = ev;
    if (qd > 8) return alpha;
    for (const m of order(c._moves({ legal: true }).filter(x => x.captured || x.promotion))) {
      const d = gain(m);
      c._makeMove(m);
      let v;
      try { v = -quiesce(-beta, -alpha, -(ev + d), qd + 1); } finally { c._undoMove(); }
      if (v >= beta) return v;
      if (v > alpha) alpha = v;
    }
    return alpha;
  }
  function search(depth, alpha, beta, ev, ply) {
    tick();
    const moves = c._moves({ legal: true });
    if (!moves.length) return c._isKingAttacked(c._turn) ? -MATE + ply : 0;
    if (depth <= 0) return quiesce(alpha, beta, ev, 0);
    for (const m of order(moves)) {
      const d = gain(m);
      c._makeMove(m);
      let v;
      try { v = -search(depth - 1, -beta, -alpha, -(ev + d), ply + 1); } finally { c._undoMove(); }
      if (v >= beta) return v;
      if (v > alpha) alpha = v;
    }
    return alpha;
  }

  const ev0 = staticScore(c);
  let root = order(c._moves({ legal: true })).map(m => ({ m, score: 0 }));
  if (!root.length) return "0000";
  let done = root;
  try {
    for (let depth = 1; depth <= maxDepth; depth++) {
      let best = -Infinity;
      const scored = [];
      for (const r of root) {
        const d = gain(r.m);
        c._makeMove(r.m);
        let v;
        // Keep moves close to the best exact enough to choose among them.
        try { v = -search(depth - 1, -MATE, -(best - slack - 1), -(ev0 + d), 1); } finally { c._undoMove(); }
        scored.push({ m: r.m, score: v });
        if (v > best) best = v;
      }
      root = scored.sort((a, b) => b.score - a.score);
      done = root;
      if (best > MATE - 1000) break;   // a forced mate: no need to look further
    }
  } catch (e) { if (e !== STOP) throw e; }
  const top = done[0].score;
  const near = done.filter(r => r.score >= top - slack);
  const pick = near[Math.floor(Math.random() * near.length)].m;
  return name(pick.from) + name(pick.to) + (pick.promotion || "");
}

// Returns a function that takes UCI commands; replies go to emit, one line at a time.
export function builtInEngine(Chess, emit) {
  let elo = 1500, board = new Chess();
  return cmd => {
    cmd = cmd.trim();
    if (cmd === "uci") {
      emit("id name Built-in engine");
      emit("option name UCI_Elo type spin default 1500 min 400 max 2000");
      emit("uciok");
    } else if (cmd === "isready") emit("readyok");
    else if (cmd.startsWith("setoption name UCI_Elo value ")) elo = Number(cmd.split(" ").pop()) || elo;
    else if (cmd.startsWith("position startpos")) {
      board = new Chess();
      for (const lan of (cmd.split(" moves ")[1] || "").split(" ").filter(Boolean))
        board.move({ from: lan.slice(0, 2), to: lan.slice(2, 4), promotion: lan[4] });
    } else if (/^go\b/.test(cmd)) {
      const movetime = Number(cmd.match(/movetime (\d+)/)?.[1] ?? 1000);
      setTimeout(() => emit("bestmove " + think(board, movetime, elo)), 60);   // let the screen update first
    }
  };
}
