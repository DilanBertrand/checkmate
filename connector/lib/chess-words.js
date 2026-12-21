// Reading a move the way a person says or writes it: "knight f3", "Nf3", "pawn takes d5",
// "castle kingside", "g1f3". The same reader as the phone page (phone/app.js); a move counts
// only when it matches exactly one legal move. Never a guess.
export const PIECE_NAME = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

const PIECE_WORDS = { king: "k", kings: "k", queen: "q", queens: "q", rook: "r", rooks: "r", rock: "r",
  bishop: "b", bishops: "b", knight: "n", knights: "n", night: "n", nights: "n", nite: "n", horse: "n",
  pawn: "p", pawns: "p", pond: "p", pon: "p" };
const FILE_WORDS = { a: 0, alpha: 0, alfa: 0, b: 1, be: 1, bee: 1, bravo: 1, c: 2, see: 2, sea: 2, charlie: 2,
  d: 3, dee: 3, delta: 3, e: 4, echo: 4, f: 5, ef: 5, eff: 5, foxtrot: 5, g: 6, gee: 6, golf: 6,
  h: 7, aitch: 7, hotel: 7 };
const RANK_WORDS = { 1: 0, one: 0, won: 0, 2: 1, two: 1, 3: 2, three: 2, tree: 2, 4: 3, four: 3, fore: 3,
  5: 4, five: 4, 6: 5, six: 5, 7: 6, seven: 6, 8: 7, eight: 7, ate: 7 };
const MAYBE_RANK = { to: 1, too: 1, two: 1, for: 3 };   // a rank, or filler as in "knight to f3"
const CAPTURE = new Set(["takes", "take", "taking", "captures", "capture", "x"]);
const CASTLE = new Set(["castle", "castles", "castling", "castled"]);
const SIDE = { kingside: "k", short: "k", queenside: "q", long: "q" };
const PROMOTE = new Set(["promote", "promotes", "promoted", "promoting", "promotion", "equals", "becomes"]);
const FILLER = new Set(["on", "from", "at", "the", "square", "check", "mate", "checkmate", "move", "moves",
  "goes", "go", "please", "and", "um", "uh", "er", "then", "my", "piece", "plus", "with"]);

function words(text) {
  return text.toLowerCase().replace(/ı/g, "i").normalize("NFD").replace(/[\u0300-\u036f]/g, "")   // Turkish letters too
    .replace(/(\d)\.(\d)/g, "$1§$2").replace(/[’']/g, "").replace(/[^a-z0-9§\s]/g, " ").replace(/§/g, ".")
    .replace(/\b(king|queen)s? side\b/g, "$1side")
    .split(/\s+/).filter(Boolean);
}

// Each word becomes atoms; a word that can mean two things gives two choices.
function atomsOf(ws) {
  const out = [];
  for (const w of ws) {
    let m;
    if (w in PIECE_WORDS) out.push([{ t: "piece", v: PIECE_WORDS[w] }]);
    else if (CAPTURE.has(w)) out.push([{ t: "x" }]);
    else if (CASTLE.has(w)) out.push([{ t: "castle" }]);
    else if (w in SIDE) out.push([{ t: "side", v: SIDE[w] }]);
    else if (PROMOTE.has(w)) out.push([{ t: "promote" }]);
    else if (w in MAYBE_RANK) out.push([{ t: "rank", v: MAYBE_RANK[w] }, null]);
    else if (FILLER.has(w)) continue;
    else if (w in FILE_WORDS) out.push([{ t: "file", v: FILE_WORDS[w] }]);
    else if (w in RANK_WORDS) out.push([{ t: "rank", v: RANK_WORDS[w] }]);
    else if (w === "before") out.push([{ t: "file", v: 1 }], [{ t: "rank", v: 3 }]);
    else if ((m = w.match(/^([a-h])([1-8])(?:([a-h])([1-8]))?$/))) {
      for (let i = 1; i < 5 && m[i]; i += 2) out.push([{ t: "file", v: m[i].charCodeAt(0) - 97 }], [{ t: "rank", v: +m[i + 1] - 1 }]);
    } else return null;   // a word we don't know: don't guess around it
  }
  return out;
}

function readings(choices) {
  let all = [[]];
  for (const options of choices) {
    const next = [];
    for (const r of all) for (const o of options) next.push(o ? [...r, o] : r);
    all = next;
    if (all.length > 64) return all.slice(0, 64);
  }
  return all;
}

const sq = (f, r) => "abcdefgh"[f] + (r + 1);

// Grammar: [piece] [from-file] [from-rank] [takes] file rank [promote] [piece], or castle [side].
function parseAtoms(atoms) {
  if (!atoms.length) return null;
  if (atoms.some(a => a.t === "castle")) {
    const rest = atoms.filter(a => a.t !== "castle");
    if (!rest.length) return { castle: "any" };
    return rest.length === 1 && rest[0].t === "side" ? { castle: rest[0].v } : null;
  }
  const spec = { piece: null, to: null, fromFile: null, fromRank: null, capture: false, promotion: null };
  let i = 0;
  if (atoms[0].t === "piece") spec.piece = atoms[i++].v;
  const body = [];
  while (i < atoms.length && atoms[i].t !== "promote" && atoms[i].t !== "piece") body.push(atoms[i++]);
  if (i < atoms.length) {
    if (atoms[i].t === "promote") i++;
    if (i !== atoms.length - 1 || atoms[i].t !== "piece" || !"qrbn".includes(atoms[i].v)) return null;
    spec.promotion = atoms[i].v;
  }
  const units = [];
  for (let j = 0; j < body.length; j++) {
    const a = body[j];
    if (a.t === "file" && body[j + 1]?.t === "rank") { units.push({ t: "sq", f: a.v, r: body[j + 1].v }); j++; }
    else if (a.t === "file" || a.t === "rank" || a.t === "x") units.push(a);
    else return null;
  }
  const dest = units.pop();
  if (!dest || dest.t !== "sq") return null;
  spec.to = sq(dest.f, dest.r);
  if (units.at(-1)?.t === "x") { spec.capture = true; units.pop(); }
  if (units.length > 1) return null;
  const from = units[0];
  if (from?.t === "sq") { spec.fromFile = from.f; spec.fromRank = from.r; }
  else if (from?.t === "file") spec.fromFile = from.v;
  else if (from?.t === "rank") spec.fromRank = from.v;
  else if (from) return null;
  return spec;
}

const SAN = /^([NBRQK])?([a-h])?([1-8])?[-x:]?([a-h][1-8])(?:=?([NBRQnbrq]))?[+#!?]*$/;

function typedSpecs(raw) {
  const t = raw.trim();
  if (/\s/.test(t)) return null;
  if (/^(o-o-o|0-0-0)[+#]?$/i.test(t)) return [{ castle: "q" }];
  if (/^(o-o|0-0)[+#]?$/i.test(t)) return [{ castle: "k" }];
  let m = t.match(/^([a-h][1-8])-?([a-h][1-8])([nbrq])?$/);
  if (m) return [{ uci: m[1] + m[2] + (m[3] || "") }];
  m = t.match(SAN) || (/^[nrqk][a-h1-8x]/.test(t) && (t[0].toUpperCase() + t.slice(1)).match(SAN));
  if (!m) return null;
  return [{ piece: (m[1] || "p").toLowerCase(), fromFile: m[2] ? m[2].charCodeAt(0) - 97 : null,
            fromRank: m[3] ? +m[3] - 1 : null, to: m[4], capture: t.includes("x"),
            promotion: m[5] ? m[5].toLowerCase() : null }];
}

function spokenSpecs(text) {
  const choices = atomsOf(words(text));
  if (!choices) return [];
  return readings(choices).map(parseAtoms).filter(Boolean);
}

function matching(game, spec) {
  const moves = game.moves({ verbose: true });
  if (spec.uci) return moves.filter(m => m.lan === spec.uci || (spec.uci.length === 4 && m.lan.slice(0, 4) === spec.uci));
  if (spec.castle) return moves.filter(m => (spec.castle !== "q" && m.flags.includes("k")) || (spec.castle !== "k" && m.flags.includes("q")));
  const piece = spec.piece || "p";
  return moves.filter(m => {
    if (m.piece !== piece || m.to !== spec.to) return false;
    if (spec.fromFile != null && m.from.charCodeAt(0) - 97 !== spec.fromFile) return false;
    if (spec.fromRank != null && +m.from[1] - 1 !== spec.fromRank) return false;
    const takes = m.flags.includes("c") || m.flags.includes("e");
    if (spec.capture && !takes) return false;
    if (piece === "p" && takes && !spec.capture && spec.fromFile == null) return false;  // pawns say "takes"
    if (spec.promotion && m.promotion !== spec.promotion) return false;
    return true;
  });
}

export function readMove(game, text) {
  const specs = typedSpecs(text) || spokenSpecs(text);
  if (!specs.length) return { status: "unclear", moves: [] };
  const found = new Map();
  for (const s of specs) for (const m of matching(game, s)) found.set(m.lan, m);
  const moves = [...found.values()];
  return { status: moves.length === 1 ? "move" : moves.length ? "ambiguous" : "illegal", moves };
}
