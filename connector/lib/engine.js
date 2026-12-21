// Stockfish 19 lite (single-threaded WebAssembly), the same engine as the phone page.
// The engine's bytes come from the npm package "stockfish-19-lite-wasm" and are checked
// against the SHA-256 of the official stockfish@19.0.1 file before they run. Stockfish's own
// loader, stockfish-19-lite-single.js (unchanged from stockfish@19.0.1), sits beside this
// folder; it's started the way a web page starts it, so it never touches stdin or stdout.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const WASM_SHA256 = "ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de";
const require = createRequire(import.meta.url);

export const ELO_MIN = 400, ELO_MAX = 3190;
const SF_MIN = 1320;   // Stockfish's own lowest UCI_Elo

function wasmBytes() {
  const text = readFileSync(require.resolve("stockfish-19-lite-wasm/stockfish-19-lite-single.wasm.js"), "utf8");
  const box = {};
  new Function("self", text)(box);
  const bytes = Buffer.from(box.STOCKFISH_19_LITE_SINGLE_WASM.base64, "base64");
  const sum = createHash("sha256").update(bytes).digest("hex");
  if (sum !== WASM_SHA256) throw new Error(`the engine file doesn't match the official one (${sum})`);
  return bytes;
}

let booting = null;
function boot() {
  booting ??= (async () => {
    const glue = readFileSync(new URL("../stockfish-19-lite-single.js", import.meta.url), "utf8");
    const script = {};
    const location = { href: "https://localhost/engine", origin: "https://localhost", pathname: "/engine", hash: "", search: "" };
    // Run as a page script would be, so the loader hands back its factory instead of
    // driving stdin and stdout. The engine itself still sees Node (it reads no files here:
    // its bytes are passed in), so it gets require and its own folder.
    const here = new URL("..", import.meta.url).pathname;
    new Function("document", "window", "self", "location", "module", "exports", "define", "global", "importScripts",
      "require", "__dirname", "__filename", glue)({ currentScript: script }, globalThis, globalThis, location,
      undefined, undefined, undefined, undefined, undefined, require, here, here + "stockfish-19-lite-single.js");
    if (typeof script._exports !== "function") throw new Error("the engine loader gave no engine");
    let onLine = () => {};
    const M = { listener: line => onLine(String(line)), wasmBinary: wasmBytes() };
    await script._exports(M);
    const exec = cmd => M.ccall("command", null, ["string"], [cmd], { async: /^go\b/.test(cmd) });
    return { M, exec, setListener: f => { onLine = f; } };
  })();
  booting.catch(() => { booting = null; });
  return booting;
}

let chain = Promise.resolve();
function exclusive(job) {
  const run = chain.then(job, job);
  chain = run.catch(() => {});
  return run;
}

// Below Stockfish's own lowest level the search is made shallow and reports its ten best
// moves; one is picked at random among those close enough to the best. The same rough
// scale as the phone page.
function weakSearch(elo) {
  return [Math.max(1, Math.min(7, 1 + Math.floor((elo - ELO_MIN) / 150))), 60 + (SF_MIN - elo) * 0.6];
}

// The move Stockfish plays at this Elo after these moves (UCI, from the start position).
export function bestMove(uciMoves, elo, ms = 1000) {
  elo = Math.max(ELO_MIN, Math.min(ELO_MAX, Math.round(elo)));
  const weak = elo < SF_MIN;
  return exclusive(async () => {
    const { exec, setListener } = await boot();
    const top = new Map();
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Stockfish took too long")), ms + 8000);
      setListener(line => {
        const m = line.match(/ multipv (\d+) score (cp|mate) (-?\d+)(.*?) pv (\S+)/);
        if (m && !/bound/.test(m[4])) top.set(+m[1], { move: m[5], score: m[2] === "cp" ? +m[3] : (+m[3] > 0 ? 1e5 : -1e5) - +m[3] });
        if (line.startsWith("bestmove")) { clearTimeout(timer); resolve(line.split(/\s+/)[1]); }
      });
    });
    const position = "position startpos" + (uciMoves.length ? " moves " + uciMoves.join(" ") : "");
    if (weak) {
      ["setoption name UCI_LimitStrength value false", "setoption name MultiPV value 10", position,
        `go depth ${weakSearch(elo)[0]} movetime ${ms}`].forEach(exec);
    } else {
      ["setoption name MultiPV value 1", "setoption name UCI_LimitStrength value true", `setoption name UCI_Elo value ${elo}`,
        position, `go movetime ${ms}`].forEach(exec);
    }
    const best = await done;
    if (!weak || !top.size) return best;
    const ranked = [...top.values()].sort((a, b) => b.score - a.score);
    const near = ranked.filter(x => x.score >= ranked[0].score - weakSearch(elo)[1]);
    return near[Math.floor(Math.random() * near.length)].move;
  });
}
