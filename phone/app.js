// Voice chess coach for the phone: say (with the keyboard's microphone, which then keeps
// listening: see "hands-free") or type a move, Stockfish answers. A move is played only when
// what was entered matches exactly one legal move; otherwise the page asks again. Stockfish
// runs here, on the phone: see the "Stockfish" section below for where it comes from.
let Chess;
try {
  ({ Chess } = await import("https://cdn.jsdelivr.net/npm/chess.js@1.4.0/dist/esm/chess.js"));
} catch (e) {
  document.getElementById("status").textContent = "No connection";
  document.getElementById("words").textContent = "Couldn't download the chess rules. Check your connection, then reload the page.";
  throw e;
}

{
const $ = id => document.getElementById(id);
const STORE = "voice-chess-coach.v1";
const PIECE_NAME = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };

// ------------------------------------------------------------------ reading what was said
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

function matching(spec) {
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

function readMove(text) {
  const specs = typedSpecs(text) || spokenSpecs(text);
  if (!specs.length) return { status: "unclear", moves: [] };
  const found = new Map();
  for (const s of specs) for (const m of matching(s)) found.set(m.lan, m);
  const moves = [...found.values()];
  return { status: moves.length === 1 ? "move" : moves.length ? "ambiguous" : "illegal", moves };
}

// ------------------------------------------------------------------ commands and numbers
const SMALL = { zero: 0, oh: 0, one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

function toNumber(ws) {
  ws = ws.filter(w => w !== "and" && w !== "a");
  if (!ws.length) return null;
  const joined = ws.join("");
  if (/^\d+(\.\d+)?$/.test(joined)) return Number(joined);
  const p = ws.indexOf("point");
  if (p >= 0) {
    const whole = p ? toNumber(ws.slice(0, p)) : 0;
    const frac = ws.slice(p + 1).map(w => (/^\d$/.test(w) ? w : SMALL[w] <= 9 ? SMALL[w] : "x")).join("");
    return whole != null && /^\d+$/.test(frac) ? Number(`${whole}.${frac}`) : null;
  }
  const val = w => (/^\d+$/.test(w) ? Number(w) : w in SMALL ? SMALL[w] : w in TENS ? TENS[w] : null);
  if (ws.length > 1 && ws.every(w => val(w) != null && val(w) <= 9)) return Number(ws.map(val).join(""));  // one five zero zero
  if (!ws.includes("hundred") && !ws.includes("thousand") && ws.length >= 2) {                      // twelve fifty
    const head = val(ws[0]), rest = toNumber(ws.slice(1));
    if (head >= 10 && head < 100 && rest != null && rest > 0 && rest < 100) return head * 100 + rest;
  }
  let total = 0, cur = 0;
  for (const w of ws) {
    if (val(w) != null) cur += val(w);
    else if (w === "hundred") cur = (cur || 1) * 100;
    else if (w === "thousand") { total += (cur || 1) * 1000; cur = 0; }
    else return null;
  }
  return total + cur;
}

function parseCommand(ws) {
  const s = ws.join(" ");
  let m;
  if (/^(new game|newgame|restart|start over|reset)$/.test(s)) return ["new"];
  // Your side: "I'm white", "I'll play black", "new game as black", "color white"; Turkish
  // "beyazım" / "ben siyahım". A bare "white" isn't enough: talk nearby could say it.
  const NEW = "(?:new game|start(?: a)?(?: new)? game|start over|restart)";
  const ME = "(?:i m|im|i am|ill be|i ll be|i will be|ill play|i ll play|i will play|i play|i want to be|i want to play|" +
    "i wanna be|i wanna play|let me be|let me play|ill take|i ll take|i take|i m playing|im playing|i am playing|" +
    "lets play|let s play|play as|play|playing|color|colour|collar|side)";
  const COLOR = "(white|whites|wight|black|blacks)";
  if ((m = s.match(new RegExp(`^(?:${NEW}(?: and)? )?${ME} (?:as |the |with )?${COLOR}(?: pieces| side| please| now| this time| again)?$`))) ||
      (m = s.match(new RegExp(`^${NEW}(?: as| with| on)? ${COLOR}$`))))
    return ["color", m[1].startsWith("w") ? "white" : "black"];
  if ((m = s.match(/^(?:ben (beyaz|siyah)(?:im)?|(beyaz|siyah)im)$/))) return ["color", (m[1] || m[2]) === "beyaz" ? "white" : "black"];
  const t = s.replace(/^(?:please )?(?:set|change|make|put|switch)(?: the| your| its| stockfish(?:s)?| opponent(?:s)?)* /, "");
  const ELO = "(?:elo|hello|ello|e l o|eloh|ilo|level|rating|strength)(?: rating| level)?";
  if ((m = t.match(new RegExp(`^${ELO} ?(.*)$`)) || t.match(new RegExp(`^(.+?) ?${ELO}$`))))
    return ["elo", toNumber(m[1].split(" ").filter(w => w && !/^(to|of|at|is|be|the|please)$/.test(w)))];
  if ((m = s.match(/^(?:time|thinking time) ?(.*)$/))) {
    return ["time", toNumber(m[1].split(" ").filter(w => !/^(seconds?|secs?|s)$/.test(w)))];
  }
  if (/^(undo|take back|takeback|take it back)$/.test(s)) return ["undo"];
  if (/^(repeat|again|say again|repeat that)$/.test(s)) return ["repeat"];
  if (/^(board|show board|show the board|hide board|hide the board)$/.test(s)) return ["board"];
  if (/^(help|commands)$/.test(s)) return ["help"];
  if ((m = s.match(/^(?:speak|voice|sound) (on|off)$/))) return ["speak", m[1] === "on"];
  return null;
}

// ------------------------------------------------------------------ Stockfish
// Stockfish 19 lite (WebAssembly). This page may load scripts from jsDelivr but may not
// download a .wasm file, so the engine's bytes come base64-encoded in a script, npm package
// "stockfish-19-lite-wasm" 19.0.1. The browser checks that script against a pinned hash
// (integrity), and the page checks the decoded bytes against the SHA-256 of the official
// stockfish@19.0.1 file before running them. Stockfish's own loader for those bytes,
// stockfish-19-lite-single.js (from the npm package stockfish@19.0.1, unchanged), is kept
// beside this file. Fallbacks: Stockfish's JavaScript build, then a small built-in engine.
const PAGE_VERSION = "2026-12-21.5";
const LITE = {
  urls: ["https://cdn.jsdelivr.net/npm/stockfish-19-lite-wasm@19.0.1/stockfish-19-lite-single.wasm.js",
         "https://unpkg.com/stockfish-19-lite-wasm@19.0.1/stockfish-19-lite-single.wasm.js"],
  integrity: "sha384-v35EQDb3HTFE2RH+aQpRV/YUaiS8Am6vJvVurFVrcQ6SwdKobaaTLVhHyAtpuHK7",
  sha256: "ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de",
};
const ASM = ["https://cdn.jsdelivr.net/npm/stockfish@19.0.2/bin/stockfish-19-asm.js",
             "https://unpkg.com/stockfish@19.0.2/bin/stockfish-19-asm.js"];
const here = file => new URL(file, import.meta.url).href;

const engine = { post: null, min: 1320, max: 3190, name: "", problems: [], builtIn: false };
let pending = null, chain = Promise.resolve(), engineReady;
let lineHandler = () => {};
const feed = line => lineHandler(String(line));

// What happened while starting: shown if nothing starts, and saved to this artifact's own
// storage (when the page has it) so a failure on a phone can be looked into afterwards.
const t0 = performance.now();
const trace = [];
const loadId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 6);
let store = null, writing = false, writeAgain = false;
function note(text) {
  trace.push(`${((performance.now() - t0) / 1000).toFixed(1)}s ${text}`);
  saveTrace();
}
async function saveTrace() {
  if (!store) return;
  if (writing) { writeAgain = true; return; }
  writing = true;
  try {
    await store.doc(`startups/${loadId}`).set({ at: new Date().toISOString(), page: PAGE_VERSION,
      agent: navigator.userAgent, engine: engine.name || null, steps: trace.slice(-80) });
  } catch {}
  writing = false;
  if (writeAgain) { writeAgain = false; saveTrace(); }
}
self.claude?.use?.("db").then(d => { store = d; saveTrace(); if (d) syncSaved(); }).catch(() => {});
addEventListener("error", e => note(`page error: ${e.message}`));
addEventListener("unhandledrejection", e => note(`page error: ${e.reason?.message || e.reason}`));

function onEngineLine(line) {
  if (!pending) return;
  if (pending.collect && line.startsWith("info ")) pending.collect(line);
  if (line.startsWith(pending.kind)) { const p = pending; pending = null; p.resolve(line); }
}
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })])
    .finally(() => clearTimeout(timer));
}

// Send "uci" and wait for "uciok", noting the Elo range the engine allows.
function handshake(post, wait) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${wait / 1000} s`)), wait);
    lineHandler = line => {
      const m = line.match(/^option name UCI_Elo type spin default \d+ min (\d+) max (\d+)/);
      if (m) { engine.min = +m[1]; engine.max = +m[2]; }
      if (line.startsWith("startup error")) { clearTimeout(timer); reject(new Error(line.slice(15))); }
      if (line.startsWith("uciok")) { clearTimeout(timer); lineHandler = onEngineLine; resolve(); }
    };
    post("uci");
  });
}

function loadScript(src, { integrity, wait = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    if (integrity) { el.integrity = integrity; el.crossOrigin = "anonymous"; }
    const timer = setTimeout(() => { el.remove(); reject(new Error("the download took too long")); }, wait);
    el.onload = () => { clearTimeout(timer); resolve(el); };
    el.onerror = () => { clearTimeout(timer); el.remove(); reject(new Error("couldn't download it")); };
    el.src = src;
    document.head.appendChild(el);
  });
}

// The engine's bytes, downloaded once and checked.
let liteBytesOnce = null;
function liteBytes() {
  return liteBytesOnce ??= (async () => {
    const failed = [];
    for (const url of LITE.urls) {
      const host = new URL(url).host;
      try {
        note(`downloading the engine from ${host}`);
        await loadScript(url, { integrity: LITE.integrity, wait: 60000 });
        const data = self.STOCKFISH_19_LITE_SINGLE_WASM;
        delete self.STOCKFISH_19_LITE_SINGLE_WASM;
        if (typeof data?.base64 !== "string") throw new Error("the download held no engine");
        const text = atob(data.base64);
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
        if (crypto.subtle) {
          const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
            .map(b => b.toString(16).padStart(2, "0")).join("");
          if (hash !== LITE.sha256) throw new Error("the download didn't match the official engine");
        }
        note(`engine downloaded from ${host} (${(bytes.length / 1e6).toFixed(1)} MB) and checked`);
        return bytes;
      } catch (e) {
        failed.push(`${host}: ${e.message}`);
        note(`${host}: ${e.message}`);
      }
    }
    throw new Error(failed.join("; "));
  })();
}

// In a background thread (engine.js, beside this file).
async function liteInWorker() {
  const bytes = await liteBytes();
  const wasm = URL.createObjectURL(new Blob([bytes], { type: "application/wasm" }));
  const w = new Worker(here("engine.js") + "#" + encodeURIComponent(wasm));
  w.onmessage = e => feed(e.data);
  const crashed = new Promise((_, reject) => { w.onerror = e => reject(new Error(e.message || "the background thread stopped")); });
  try {
    await Promise.race([handshake(c => w.postMessage(c), 20000), crashed]);
  } catch (e) { w.terminate(); throw e; }
  w.onerror = null;
  engine.post = c => w.postMessage(c);
}

// In the page itself. Commands go in the way the engine's own worker code sends them:
// a search or an option change waits until a search has ended.
async function startFactory(el, extra, wait) {
  if (typeof el._exports !== "function") throw new Error("the engine script gave no engine");
  const M = { listener: feed, ...extra };
  await withTimeout(el._exports(M), wait, "the engine didn't start in time");
  const waiting = [];
  const exec = cmd => M.ccall("command", null, ["string"], [cmd], { async: /^go\b/.test(cmd) });
  const drain = () => { while (waiting.length && !(M._isSearching && M._isSearching())) exec(waiting.shift()); };
  M.onDoneSearching = () => setTimeout(drain, 1);
  const post = cmd => {
    cmd = cmd.trim();
    if (/^go\b/.test(cmd)) setTimeout(() => { waiting.push(cmd); drain(); }, 60);   // let the screen update first
    else if (/^(setoption|ucinewgame)/.test(cmd)) { waiting.push(cmd); drain(); }
    else exec(cmd);
  };
  await handshake(post, wait);
  engine.post = post;
}
async function liteInPage() {
  const bytes = await liteBytes();
  const el = await loadScript(here("stockfish-19-lite-single.js"), { wait: 30000 });
  await startFactory(el, { wasmBinary: bytes }, 20000);
}
async function asmInPage(url) {
  const el = await loadScript(url, { wait: 30000 });
  await startFactory(el, {}, 60000);
}

// Last resort: this page's own small engine (builtin.js).
async function builtIn() {
  const { builtInEngine } = await import(here("builtin.js"));
  const post = builtInEngine(Chess, feed);
  await handshake(post, 5000);
  engine.post = post;
  engine.builtIn = true;
}

// iPhones and iPads start with the in-page engine; elsewhere a background thread comes first.
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
const forced = new URLSearchParams(location.search).get("engine");
const lite = [["Stockfish 19", "lite, background thread", liteInWorker], ["Stockfish 19", "lite, in page", liteInPage]];
if (forced === "page" || (apple && forced !== "worker")) lite.reverse();
const WAYS = [   // [name shown, what the try was, how]
  ...lite,
  ["Stockfish 19 (JavaScript build)", "JavaScript build, jsDelivr", () => asmInPage(ASM[0])],
  ["Stockfish 19 (JavaScript build)", "JavaScript build, unpkg", () => asmInPage(ASM[1])],
  ["Built-in engine", "built-in", builtIn],
];

async function bootAny() {
  note(`page ${PAGE_VERSION} starting on ${navigator.userAgent}`);
  for (const [i, [name, what, way]] of WAYS.entries()) {
    loading = i ? `Starting the chess engine (try ${i + 1} of ${WAYS.length})…` : "Starting Stockfish…";
    render();
    const t = performance.now();
    note(`try ${i + 1}: ${what}`);
    try {
      await way();
      engine.name = name;
      note(`try ${i + 1} worked in ${((performance.now() - t) / 1000).toFixed(1)} s`);
      $("engineNote").textContent = engine.builtIn
        ? "Stockfish couldn't start, so you're playing this page's small built-in engine: much weaker than Stockfish, and its Elo is only a rough guide. Reload to try Stockfish again."
        : `${engine.name} runs on this phone; only the engine itself is downloaded when the page opens. Your game and settings are kept in this private artifact's own storage, so they're there next time.`;
      eloCommands(clampElo(state.elo)).forEach(send);   // before any search is queued
      return;
    } catch (e) {
      engine.problems.push(`${what}: ${e?.message || e}`);
      note(`try ${i + 1} failed: ${e?.message || e}`);
    }
  }
  throw new Error("no engine");
}

function startEngine() {
  engineReady = bootAny()
    .then(() => render())
    .catch(() => {
      status("The chess engine couldn't start on this phone. Reload to try again.", true);
      $("words").textContent = "Details: " + engine.problems.join(" · ");
      throw new Error("no engine");
    });
  engineReady.catch(() => {});
}

function queue(job) {
  const run = chain.then(() => engineReady).then(job);
  chain = run.catch(() => {});
  return run;
}
function send(cmd) { engine.post(cmd); }
function ask(kind, cmds, collect = null) {
  return new Promise(resolve => { pending = { kind, resolve, collect }; cmds.forEach(send); });
}

// Strength. From Stockfish's own lowest level (UCI_Elo 1320) up, Stockfish limits itself.
// Below it, the page weakens Stockfish further: a shallow search that reports its best ten
// moves, then a random pick among those close enough to the best one. The lower the Elo,
// the bigger the mistakes allowed. Those levels are a rough guide, not a measured rating.
const ELO_FLOOR = 400;
const weakMode = () => !engine.builtIn && state.elo < engine.min;
function eloCommands(elo) {
  if (engine.builtIn || elo >= engine.min)
    return ["setoption name MultiPV value 1", "setoption name UCI_LimitStrength value true", `setoption name UCI_Elo value ${elo}`];
  return ["setoption name UCI_LimitStrength value false", "setoption name MultiPV value 10"];
}
function weakSearch(elo) {   // [depth, centipawns of slack]
  return [Math.max(1, Math.min(7, 1 + Math.floor((elo - ELO_FLOOR) / 150))), 60 + (engine.min - elo) * 0.6];
}
function pickWeak(lines, elo) {
  const ranked = [...lines.values()].sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;
  const near = ranked.filter(x => x.score >= ranked[0].score - weakSearch(elo)[1]);
  const pick = near[Math.floor(Math.random() * near.length)];
  engine.lastPick = { from: ranked.length, near: near.length, best: ranked[0].move, pick: pick.move };
  return pick.move;
}
function applyElo() {
  queue(() => {
    eloCommands(clampElo(state.elo)).forEach(send);
    return ask("readyok", ["isready"]);
  });
}
// Who the opponent is, in what the page says.
const them = () => engine.builtIn ? "The built-in engine" : "Stockfish";
const clampElo = e => Math.max(ELO_FLOOR, Math.min(engine.max, Math.round(e)));

// ------------------------------------------------------------------ game
let state = { color: "w", elo: 1500, think: 1, speak: false, moves: [] };
let game = new Chess();
let log = [];                  // one entry per move: {color, line, words, from, to}
let thinking = false, searchToken = 0, boardShown = false, loading = "Loading Stockfish…";
let tts = null, speechUnlocked = false;

function numbered(m) {
  return `${game.moveNumber()}${game.turn() === "w" ? "." : "..."} ${m.san}`;
}
function moveWords(m) {
  let text;
  if (m.flags.includes("k")) text = "castles kingside";
  else if (m.flags.includes("q")) text = "castles queenside";
  else {
    const out = [PIECE_NAME[m.piece]];
    if (game.moves({ verbose: true }).some(o => o.to === m.to && o.from !== m.from && o.piece === m.piece)) out.push("from " + m.from.toUpperCase());
    if (m.captured) out.push("takes");
    out.push(m.to.toUpperCase());
    if (m.promotion) out.push("promotes to " + PIECE_NAME[m.promotion]);
    text = out.join(" ");
  }
  return text + (m.san.endsWith("#") ? ", checkmate" : m.san.endsWith("+") ? ", check" : "");
}
function push(m) {
  const entry = { color: m.color, line: numbered(m), words: moveWords(m), from: m.from, to: m.to, check: /[+#]$/.test(m.san) };
  game.move({ from: m.from, to: m.to, promotion: m.promotion });
  log.push(entry);
  state.moves.push(m.lan);
  return entry;
}
function result() {
  if (game.isCheckmate()) return game.turn() === state.color ? `Checkmate. ${them()} wins.` : "Checkmate. You win.";
  if (game.isStalemate()) return "Draw by stalemate.";
  if (game.isInsufficientMaterial()) return "Draw: insufficient material.";
  if (game.isThreefoldRepetition()) return "Draw by repetition.";
  if (game.isDrawByFiftyMoves()) return "Draw by the 50-move rule.";
  return null;
}
function replay(moves) {
  game = new Chess(); log = []; state.moves = [];
  for (const lan of moves || []) {
    const m = game.moves({ verbose: true }).find(x => x.lan === lan);
    if (!m) break;
    push(m);
  }
}

async function engineTurn() {
  if (result() || game.turn() === state.color) return;
  const token = ++searchToken;
  thinking = true; render();
  let line;
  try {
    const ms = Math.round(state.think * 1000), weak = weakMode(), top = new Map();
    const collect = l => {   // the latest score of each of the best moves
      const m = l.match(/ multipv (\d+) score (cp|mate) (-?\d+)(.*?) pv (\S+)/);
      if (m && !/bound/.test(m[4])) top.set(+m[1], { move: m[5], score: m[2] === "cp" ? +m[3] : (+m[3] > 0 ? 1e5 : -1e5) - +m[3] });
    };
    line = await queue(() => ask("bestmove", [
      "position startpos" + (state.moves.length ? " moves " + state.moves.join(" ") : ""),
      weak ? `go depth ${weakSearch(state.elo)[0]} movetime ${ms}` : `go movetime ${ms}`], weak ? collect : null));
    if (weak) line = `bestmove ${pickWeak(top, state.elo) ?? line.split(/\s+/)[1]}`;
  } catch { thinking = false; render(); return; }
  if (token !== searchToken) return;   // taken back or restarted meanwhile
  thinking = false;
  const best = line.split(/\s+/)[1];
  const m = game.moves({ verbose: true }).find(x => x.lan === best);
  if (!m) { message(`${them()} didn't find a move.`, true); render(); return; }
  const entry = push(m);
  save(); render(true);
  const end = result();
  speak(end ? `${entry.words}. ${end}` : entry.words);
}

function newGame() {
  searchToken++; thinking = false;
  replay([]);
  queue(() => { send("ucinewgame"); return ask("readyok", ["isready"]); });
  save(); render();
  engineTurn();
}

function undo() {
  const own = state.moves.length - (state.color === "w" ? 0 : 1);
  if (own <= 0) { message("Nothing to undo."); return; }
  searchToken++; thinking = false;
  const moves = [...state.moves];
  let popped = 0;
  const turnAfter = n => (n % 2 === 0 ? "w" : "b");
  while (moves.length && (popped === 0 || turnAfter(moves.length) !== state.color)) { moves.pop(); popped++; }
  replay(moves);
  save(); render();
  message("Taken back. Your move.");
}

function handle(text) {
  const ws = words(text);
  if (!ws.length) return;
  const cmd = parseCommand(ws);
  if (cmd) return run(cmd);
  if (result()) return message("The game is over. Say “new game” or “I'm white” to play again.", true);
  if (thinking) return message(`Wait for ${them()}'s move.`, true);
  const r = readMove(text);
  if (r.status === "move") play(r.moves[0]); else explain(r, text);
}

function play(m) {
  message("");
  push(m);
  save(); render();
  const end = result();
  if (end) speak(end); else engineTurn();
}

function explain({ status: st, moves }, text) {
  if (st === "ambiguous" && new Set(moves.map(m => m.from)).size === 1) {
    message(`Promote to what? Say e.g. “pawn ${moves[0].to} queen”.`, true);
  } else if (st === "ambiguous") {
    const firsts = [...new Map(moves.map(m => [m.from, m])).values()];
    const ex = firsts[0];
    message(`Which one: ${firsts.map(m => m.san).join(" or ")}? Add the starting square, e.g. “${PIECE_NAME[ex.piece]} ${ex.from} ${ex.to}”.`, true);
  } else if (st === "illegal") {
    message(`Not a legal move: “${text}”.`, true);
  } else {
    message(`Didn't catch “${text}”. Please say it again.`, true);
  }
}

function run([name, value]) {
  if (name === "new") { newGame(); message("New game."); }
  else if (name === "color") {
    const c = value[0], fresh = state.moves.length <= (c === "b" ? 1 : 0);
    if (state.color === c && fresh && !result()) {   // already set up that way: nothing to restart
      render();
      return message(`You're ${value}.${game.turn() === c && !thinking && engine.post ? " Your move." : ""}`);
    }
    state.color = c; newGame(); message(`New game. You're ${value}.`);
  }
  else if (name === "elo") {
    if (value == null || value < 100) return message("Give the Elo as a number, e.g. “elo 1500”.", true);
    setElo(value);
  } else if (name === "time") {
    if (value == null || value <= 0) return message("Give the time in seconds, e.g. “time 2”.", true);
    setThink(value);
  } else if (name === "undo") undo();
  else if (name === "repeat") {
    const last = [...log].reverse().find(e => e.color !== state.color);
    if (!last) return message("No reply to repeat yet.");
    render(); flash(); speak(last.words);
  } else if (name === "board") { boardShown = !boardShown; render(); }
  else if (name === "help") { $("help").open = true; $("help").scrollIntoView({ behavior: "smooth" }); }
  else if (name === "speak") { state.speak = value; save(); render(); message(value ? "Replies will be spoken." : "Replies won't be spoken."); }
}

function setElo(value) {
  const elo = clampElo(value);
  state.elo = elo; save(); applyElo(); render();
  const rough = !engine.builtIn && elo < engine.min ? ` Below ${engine.min}, Stockfish's own lowest level, it's an approximate level.` : "";
  message((elo === Math.round(value) ? `Elo ${elo}.` : `Elo ${elo} (you can choose ${ELO_FLOOR} to ${engine.max}).`) + rough);
}
function setThink(value) {
  state.think = Math.round(Math.max(0.1, Math.min(60, value)) * 10) / 10;
  save(); render();
  message(`${them()} thinks ${state.think} s per move.`);
}

// ------------------------------------------------------------------ speech out (optional)
function speak(text) {
  if (!state.speak || !text) return;
  hush(1500 + text.length * 90);   // the microphone may hear the page's own voice: don't take it as yours
  const done = () => hush(700);
  if (tts) { tts.speak(text).then(done, () => fallbackSpeak(text)); return; }
  fallbackSpeak(text);
}
function fallbackSpeak(text) {
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.onend = u.onerror = () => hush(700);
    speechSynthesis.speak(u);
  } catch { /* no voice here: the reply is on screen */ }
}
function unlockSpeech() {   // iPhones only speak after a tap has started speech once
  if (speechUnlocked || !state.speak || tts) return;
  speechUnlocked = true;
  try { speechSynthesis.speak(new SpeechSynthesisUtterance("")); } catch { /* ignore */ }
}

// ------------------------------------------------------------------ hands-free
// Once the keyboard's microphone is on (or iPhone Voice Control), what you say keeps arriving
// in the box, and the page acts on it by itself after a short pause, with no Play tap:
//   - a command when the whole phrase is one ("I'm white", "new game", "undo", "elo 1200");
//   - a move when the phrase is one that names its piece or "castle" ("knight f3"), ends in
//     one ("so, knight f3"), or is one written move ("E4", "Nf3");
//   - anything else is only shown as heard, so talk around you doesn't play moves.
// A phrase that could still be finished ("knight", "pawn e8", "castle") waits a little longer
// for the rest. Letters typed one at a time still wait for Play. The box's text isn't changed
// while you talk (that can upset the iPhone's dictation): the page notes how much of it it
// has dealt with, and empties the box when the keyboard goes away.
const LIVE_PAUSE = 900, LIVE_WAIT = 1800;
let mark = 0, markText = "", spoken = false, liveTimer = 0, quietUntil = 0;
let unsure = "";   // the last move heard without its piece's name: Play plays it
const COMPACT = /^(?:[nbrqk]?[a-h]?[1-8]?x?[a-h][1-8](?:=?[nbrq])?[+#]?|[a-h][1-8][a-h][1-8][nbrq]?|o-o(?:-o)?|0-0(?:-0)?)$/i;
const squash = s => s.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

function hush(ms) { quietUntil = Math.max(quietUntil, performance.now() + ms); }

function fixMark() {   // dictation may revise text it already wrote: find the dealt-with part again
  const v = $("say").value;
  if (v.slice(0, mark) === markText) return;
  const want = squash(markText);
  let i = 0, got = "";
  while (i < v.length && got.length < want.length) got += squash(v[i++]);
  mark = got === want ? i : v.length;   // can't tell what changed: count it all as dealt with
  markText = v.slice(0, mark);
}
function consume() {
  const v = $("say").value;
  mark = v.length; markText = v; spoken = false;
  clearTimeout(liveTimer); liveTimer = 0;
}
function heard(text, note = "") {
  const t = text.trim().replace(/\s+/g, " ");
  $("heard").textContent = t ? `Heard: “${t}”${note ? ` (${note})` : ""}` : "";
}

// A move needs a piece's name or "castle" in what was said, or to be one written move.
function strong(text, ws) {
  const tokens = text.trim().split(/\s+/).map(t => t.replace(/[.,!?;:]+$/, "")).filter(Boolean);
  return ws.some(w => w in PIECE_WORDS || CASTLE.has(w)) || (tokens.length === 1 && COMPACT.test(tokens[0]));
}
function spokenMove(text, ws) {   // {text, result} for the move the phrase is or ends with
  const whole = readMove(text.trim());
  if (whole.status !== "unclear" && strong(text, ws)) return { text: text.trim(), result: whole };
  for (let i = 1; i < ws.length; i++) {
    if (!(ws[i] in PIECE_WORDS || CASTLE.has(ws[i]))) continue;
    const part = ws.slice(i).join(" "), r = readMove(part);
    if (r.status !== "unclear") return { text: part, result: r };
  }
  return null;
}

function onSayInput(e) {
  const t = e.inputType || "";
  clearTimeout(liveTimer); liveTimer = 0;
  if (!$("say").value) { consume(); heard(""); return; }   // emptied: start counting afresh
  if (t.startsWith("insert") && !(t === "insertText" && (e.data || "").length <= 1)) spoken = true;   // words at a time
  if (!spoken) return;
  fixMark();
  const pending = $("say").value.slice(mark).trim();
  $("heard").textContent = pending ? `Hearing: “${pending}”` : "";
  liveTimer = setTimeout(() => settle(false), LIVE_PAUSE);
}

function settle(late) {
  liveTimer = 0;
  fixMark();
  const text = $("say").value.slice(mark);
  if (!text.trim()) return consume();
  unsure = "";
  if (performance.now() < quietUntil) return consume();   // the page's own voice
  const ws = words(text);
  const cmd = ws.length ? parseCommand(ws) : null;
  if (cmd) { consume(); heard(text); return run(cmd); }
  const found = spokenMove(text, ws);
  const unfinished = found && (found.result.status !== "move" || CASTLE.has(words(found.text).at(-1)));
  if (found && !(unfinished && !late)) {
    if (thinking) { liveTimer = setTimeout(() => settle(late), 300); return; }   // after the reply
    consume(); heard(text);
    if (result()) return message("The game is over. Say “new game” or “I'm white” to play again.", true);
    return found.result.status === "move" ? play(found.result.moves[0]) : explain(found.result, found.text);
  }
  if (!late && (found || strong(text, ws))) { liveTimer = setTimeout(() => settle(true), LIVE_WAIT); return; }   // the rest may come
  consume();
  const r = readMove(text.trim());
  if (r.status === "move") {   // a move, but said without its piece: could be talk nearby, so ask
    unsure = text;
    heard(text, "not played");
    return message(`Say the piece too, e.g. “${PIECE_NAME[r.moves[0].piece]} ${r.moves[0].to}”, or tap Play.`, true);
  }
  if (ws[0] in PIECE_WORDS || CASTLE.has(ws[0])) {   // sounds like a move we couldn't make out
    heard(text); return message(`Didn't catch a move in “${text.trim()}”. Please say it again.`, true);
  }
  heard(text, "not a move");
}

// Keep the screen on while playing, where the phone lets this page do that.
let wake = null, wakeNoted = false;
async function keepAwake() {
  if (wake || !navigator.wakeLock || document.visibilityState !== "visible") return;
  try {
    wake = await navigator.wakeLock.request("screen");
    wake.addEventListener("release", () => { wake = null; });
    if (!wakeNoted) { wakeNoted = true; note("screen kept on"); }
  } catch (e) { if (!wakeNoted) { wakeNoted = true; note(`screen can't be kept on here: ${e.name}`); } }
}

// ------------------------------------------------------------------ screen
function message(text, warn = false) { const el = $("msg"); el.textContent = text; el.classList.toggle("warn", warn); }
function status(text, warn = false) { $("status").textContent = text; $("status").style.color = warn ? "var(--accent)" : ""; }
function flash() { const r = $("reply"); r.classList.add("flash"); setTimeout(() => r.classList.remove("flash"), 700); }

function render(fresh = false) {
  const side = state.color === "w" ? "white" : "black";
  if (engine.post) status(`You're ${side} · Elo ${state.elo} · ${state.think} s${engine.builtIn ? " · built-in engine (Stockfish couldn't start)" : ""}`);
  const end = result();
  const reply = [...log].reverse().find(e => e.color !== state.color);
  const mine = [...log].reverse().find(e => e.color === state.color);
  const card = $("reply");
  card.classList.toggle("thinking", thinking);
  card.classList.toggle("check", !!(reply && reply === log.at(-1) && reply.check));
  if (thinking) {
    $("who").textContent = engine.post ? `${them()} is thinking…` : loading;
    $("move").textContent = reply ? reply.line : "…";
    $("words").textContent = reply ? reply.words : "";
  } else if (end) {
    $("who").textContent = "Game over";
    $("move").textContent = end.includes("You win") ? "You win" : end.includes(`${them()} wins`) ? `${them()} wins` : "Draw";
    $("words").textContent = log.length ? `${end} Last move ${log.at(-1).line}.` : end;
  } else if (reply) {
    $("who").textContent = them();
    $("move").textContent = reply.line;
    $("words").textContent = reply.words.charAt(0).toUpperCase() + reply.words.slice(1);
  } else {
    $("who").textContent = `You're ${side}`;
    $("move").textContent = "Your move";
    $("words").textContent = engine.post ? (state.color === "w" ? "Say your first move, e.g. “pawn e4”." : "") : engine.problems.length && !loading ? "" : loading;
  }
  $("mine").textContent = mine ? `You: ${mine.line}` : "";
  if (fresh) flash();
  $("sWhite").setAttribute("aria-pressed", String(state.color === "w"));
  $("sBlack").setAttribute("aria-pressed", String(state.color === "b"));
  if (document.activeElement !== $("elo")) $("elo").value = state.elo;
  $("eloRange").value = state.elo;
  $("eloRange").min = ELO_FLOOR; $("eloRange").max = engine.max;
  const t = String(state.think), sel = $("think");
  if (![...sel.options].some(o => o.value === t)) sel.add(new Option(`${t} s`, t));
  sel.value = t;
  $("speak").checked = state.speak;
  $("bBoard").textContent = boardShown ? "Hide board" : "Board";
  drawBoard();
}

function drawBoard() {
  const el = $("board");
  el.hidden = !boardShown;
  if (!boardShown) return;
  const white = state.color === "w";
  const ranks = white ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const files = white ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const last = log.at(-1);
  const cells = [];
  for (const r of ranks) {
    cells.push(`<div class="c">${r + 1}</div>`);
    for (const f of files) {
      const name = sq(f, r), p = game.get(name);
      const cls = [(f + r) % 2 ? "l" : "d", last && (last.from === name || last.to === name) ? "hl" : "", p ? p.color : ""].join(" ");
      cells.push(`<div class="${cls}" aria-label="${name}${p ? " " + (p.color === "w" ? "white " : "black ") + PIECE_NAME[p.type] : ""}">${p ? GLYPH[p.type] + "\uFE0E" : ""}</div>`);
    }
  }
  cells.push('<div class="c"></div>', ...files.map(f => `<div class="c">${"abcdefgh"[f]}</div>`));
  el.innerHTML = cells.join("");
}

// ------------------------------------------------------------------ saving
// Your side, the Elo, the thinking time and the game in progress are kept on the phone and,
// because the Claude app may clear a page's own storage, also in this artifact's storage
// (document coach/state), so nothing needs setting up again. The newer copy wins.
const REMOTE = "coach/state";
let remoteRead = false, remoteBusy = false, remoteAgain = false, changedSinceStart = false;
let started; const startedOnce = new Promise(r => { started = r; });
function save() {
  state.savedAt = Date.now(); changedSinceStart = true;
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* private mode: fine */ }
  saveRemote();
}
async function saveRemote() {
  if (!store || !remoteRead) return;   // never write before knowing what's there
  if (remoteBusy) { remoteAgain = true; return; }
  remoteBusy = true;
  try { await store.doc(REMOTE).set({ ...state, moves: [...state.moves] }); } catch { /* the phone's copy stays */ }
  remoteBusy = false;
  if (remoteAgain) { remoteAgain = false; saveRemote(); }
}
async function syncSaved() {
  await startedOnce;
  let snap;
  try { snap = await withTimeout(store.doc(REMOTE).get(), 10000, "no answer in 10 s"); }
  catch (e) { note(`saved game: artifact storage unreadable (${e?.message || e})`); return; }
  if (!snap.exists) {
    if (snap.metadata?.fromCache) { note("saved game: artifact storage not reachable"); return; }
    remoteRead = true;
    note("saved game: none in artifact storage yet");
    if (state.savedAt) saveRemote();
    return;
  }
  remoteRead = true;
  const remote = snap.data() || {};
  if (!changedSinceStart && (remote.savedAt || 0) > (state.savedAt || 0)) {
    searchToken++; thinking = false;
    load(remote);
    try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* fine */ }
    note("saved game: taken from artifact storage");
    applyElo(); render(); engineTurn();
  } else {
    note("saved game: the phone's copy is current");
    if ((state.savedAt || 0) > (remote.savedAt || 0)) saveRemote();
  }
}
function load(data) {
  let saved = data && Array.isArray(data.moves) ? data : null, from = "the page";
  if (!saved) { try { saved = JSON.parse(localStorage.getItem(STORE)); from = "this phone"; } catch { saved = null; } }
  if (!saved || typeof saved !== "object") return "nothing saved on this phone";
  if (saved.color === "w" || saved.color === "b") state.color = saved.color;
  if (Number.isFinite(saved.elo)) state.elo = saved.elo;
  if (Number.isFinite(saved.think) && saved.think > 0) state.think = saved.think;
  state.speak = saved.speak === true;
  state.savedAt = Number.isFinite(saved.savedAt) ? saved.savedAt : 0;
  replay(Array.isArray(saved.moves) ? saved.moves.filter(x => typeof x === "string") : []);
  if (result()) replay([]);   // that game is over: start the next one, same side
  return `from ${from}, ${state.moves.length} moves`;
}

// ------------------------------------------------------------------ wiring
function start(data) {
  const from = load(data);
  render();
  startEngine();
  note(`saved game: ${from}`);
  self.claude?.hot?.snapshot?.(() => state);
  engineTurn();   // waits for the engine; plays only if it's Stockfish's turn
  started();

  const box = $("say");
  $("form").addEventListener("submit", e => {
    e.preventDefault();
    fixMark();
    const pending = box.value.slice(mark), text = pending.trim() ? pending : unsure;
    box.value = ""; consume(); unsure = "";
    box.focus();          // keep the keyboard (and its microphone) up for the next move
    unlockSpeech();
    heard("");
    if (text.trim()) handle(text);
  });
  box.addEventListener("input", onSayInput);
  box.addEventListener("pointerdown", unlockSpeech);
  box.addEventListener("focus", keepAwake);
  box.addEventListener("blur", () => {   // the keyboard (and its microphone) went away: tidy up
    if (liveTimer) return;
    fixMark();
    if (mark >= box.value.length) { box.value = ""; consume(); }
  });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && document.activeElement === box) keepAwake(); });
  $("bBoard").addEventListener("click", () => run(["board"]));
  $("bUndo").addEventListener("click", () => run(["undo"]));
  $("bRepeat").addEventListener("click", () => { unlockSpeech(); run(["repeat"]); });
  $("bNew").addEventListener("click", () => run(["new"]));
  $("sWhite").addEventListener("click", () => state.color !== "w" && run(["color", "white"]));
  $("sBlack").addEventListener("click", () => state.color !== "b" && run(["color", "black"]));
  // The iPhone number pad has no Return key: a typed Elo applies after a short pause, on
  // leaving the box, or with the − and + buttons.
  let eloTimer;
  const typedElo = () => Number($("elo").value.replace(/\D/g, ""));
  const applyTyped = () => { clearTimeout(eloTimer); const v = typedElo(); if (v >= 100 && v !== state.elo) setElo(v); else if (document.activeElement !== $("elo")) render(); };
  $("elo").addEventListener("input", () => { clearTimeout(eloTimer); if (typedElo() >= ELO_FLOOR) eloTimer = setTimeout(applyTyped, 1200); });
  $("elo").addEventListener("change", applyTyped);
  $("elo").addEventListener("blur", applyTyped);
  $("elo").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); applyTyped(); $("elo").blur(); } });
  $("eloDown").addEventListener("click", () => setElo(Math.ceil(state.elo / 100) * 100 - 100));
  $("eloUp").addEventListener("click", () => setElo(Math.floor(state.elo / 100) * 100 + 100));
  $("eloRange").addEventListener("input", e => { $("elo").value = e.target.value; });
  $("eloRange").addEventListener("change", e => setElo(Number(e.target.value)));
  $("think").addEventListener("change", e => setThink(Number(e.target.value)));
  $("speak").addEventListener("change", e => { state.speak = e.target.checked; save(); unlockSpeech(); });

  self.claude?.use?.("tts").then(t => { tts = t; }).catch(() => {});
}

const hot = self.claude?.hot;
if (hot?.ready) hot.ready(start); else start(hot?.data ?? {});

// for tests
self.__coach = { readMove: t => readMove(t), parseCommand: t => parseCommand(words(t)), toNumber: t => toNumber(words(t)),
  get game() { return game; }, get state() { return state; }, get log() { return log; }, get thinking() { return thinking; },
  handle, engine, trace, settle, get unsure() { return unsure; }, get mark() { return mark; } };
}
