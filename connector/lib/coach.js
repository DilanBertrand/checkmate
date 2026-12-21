// The one tool: given the game so far, Stockfish picks the user's move at the chosen Elo,
// and it goes to the Dynamic Island. Nothing is kept between calls: Claude sends the whole
// game each time, and every move in it is checked for legality first.
import { Chess } from "chess.js";
import { readMove, PIECE_NAME } from "./chess-words.js";
import { bestMove, ELO_MIN, ELO_MAX } from "./engine.js";
import { show } from "./island.js";

export const TOOL = {
  name: "suggest_chess_move",
  title: "Chess move on the Dynamic Island",
  description:
    "Chess coach for a game the user plays against a computer opponent in another app. Send every move of the game " +
    "so far, both sides, in order from the start; the user's side; and the strength (Elo, default 1500 unless the user " +
    "chose another). The moves are checked for legality, Stockfish picks the user's move at that Elo, and it is shown " +
    "on the user's iPhone Dynamic Island. Call it whenever it's the user's turn: at the start when they're white, and " +
    "after each move of the opponent's that they tell you. If they give only the opponent's move, they played your " +
    "last suggestion. Never say the suggested move out loud: the user reads it on the Dynamic Island. The island only changes " +
    "when you call this tool, so call it again after EVERY opponent move, with the whole game each time, even if " +
    "the position seems obvious. Never say \"Sent\" unless you called the tool in this very turn and it succeeded. Reply " +
    "with one word, \"Sent\", unless the result says there's a problem.",
  inputSchema: {
    type: "object",
    properties: {
      moves: {
        type: "array", items: { type: "string" },
        description: "Every move so far from the starting position, both sides, in order: standard notation " +
          "(\"e4\", \"Nf3\", \"O-O\", \"exd5\", \"e8=Q\") or as said (\"knight f3\"). Empty at the start.",
      },
      side: { type: "string", enum: ["white", "black"], description: "The side the user plays." },
      elo: { type: "integer", minimum: ELO_MIN, maximum: ELO_MAX, description: "Strength of the suggestion. 1500 unless the user said otherwise." },
    },
    required: ["moves", "side"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
function material(game, color) {
  return game.board().flat().reduce((sum, sq) => sum + (sq && sq.color === color ? VALUE[sq.type] : 0), 0);
}
function compact(san) {   // at most 4 characters, for the Dynamic Island's small left ear
  let t = san;
  for (const drop of "+#x=") { if (t.length <= 4) return t; t = t.split(drop).join(""); }
  if (t.length <= 4) return t;
  if (t.startsWith("O-O-O")) return "OOO";
  return (/^[NBRQK]/.test(t) ? t[0] : "") + t.match(/[a-h][1-8]/g).at(-1);
}
function spelled(m) {
  if (m.flags.includes("k")) return "castle kingside";
  if (m.flags.includes("q")) return "castle queenside";
  return `${PIECE_NAME[m.piece]} ${m.captured ? "takes " : ""}${m.to}${m.promotion ? ` (promote to ${PIECE_NAME[m.promotion]})` : ""}`;
}
function cleanMoves(moves) {
  const list = Array.isArray(moves) ? moves : String(moves ?? "").split(/\s+/);
  return list.map(m => String(m).trim().replace(/^\d+\s*\.+\s*/, "").trim()).filter(m => m && !/^\d+\.*$/.test(m));
}
function overText(game) {
  if (game.isCheckmate()) return `checkmate, ${game.turn() === "w" ? "black" : "white"} won`;
  if (game.isStalemate()) return "draw by stalemate";
  if (game.isInsufficientMaterial()) return "draw, not enough material to mate";
  if (game.isThreefoldRepetition()) return "draw by repetition";
  return "draw by the 50-move rule";
}

const reply = (text, isError = false) => ({ text, isError });
const numbered = sans => sans.map((m, i) => (i % 2 ? m : `${i / 2 + 1}. ${m}`)).join(" ");

export async function suggest({ moves, side, elo = 1500 }, key, { island = show, engine = bestMove } = {}) {
  if (side !== "white" && side !== "black") return reply('"side" must be "white" or "black". Ask the user which side they play.', true);
  elo = Number.isFinite(Number(elo)) ? Math.max(ELO_MIN, Math.min(ELO_MAX, Math.round(Number(elo)))) : 1500;
  const me = side[0], game = new Chess(), list = cleanMoves(moves);
  for (const [i, text] of list.entries()) {
    const r = readMove(game, text);
    if (r.status !== "move") {
      const whose = game.turn() === me ? "the user's" : "the opponent's";
      const why = r.status === "illegal" ? "isn't a legal move there"
        : r.status === "ambiguous" ? `could be ${r.moves.map(m => m.san).join(" or ")}`
        : "isn't a move I can read";
      const before = game.history().length ? `after ${numbered(game.history())}` : "at the start";
      return reply(`Move ${i + 1}, "${text}" (${whose}), ${why} ${before}. Nothing was sent. Ask the user to say that move again; don't guess it.`, true);
    }
    game.move({ from: r.moves[0].from, to: r.moves[0].to, promotion: r.moves[0].promotion });
  }
  if (game.isGameOver()) return reply(`The game is over: ${overText(game)}. Nothing was sent.`);
  if (game.turn() !== me) {
    const last = game.history().length ? ` (last move ${game.history().at(-1)})` : "";
    return reply(`It's the opponent's turn${last}, so there's nothing to suggest yet. Ask the user what the opponent played, then call again with that move added.`);
  }
  const best = await engine(game.history({ verbose: true }).map(m => m.lan), elo);
  const m = game.moves({ verbose: true }).find(x => x.lan === best);
  if (!m) return reply("Stockfish gave no move. Nothing was sent; try again.", true);
  const mine = material(game, me), theirs = material(game, me === "w" ? "b" : "w");
  const after = new Chess(game.fen()); after.move(m.san);
  const content = {
    template: "generic",
    state: `Play ${m.san}`,
    subtitle: `${spelled(m)} · move ${game.moveNumber()} · Elo ${elo}`,
    icon: m.flags.includes("k") || m.flags.includes("q") ? "mdi:chess-rook" : `mdi:chess-${PIECE_NAME[m.piece]}`,
    compact_label: compact(m.san),
    accent_color: after.isCheckmate() ? "green" : after.inCheck() ? "orange" : "blue",
    progress: mine + theirs ? Math.round((mine / (mine + theirs)) * 1000) / 1000 : 0.5,
  };
  const sofar = game.history();
  const track = `(For your tracking only, don't say it. The game so far is ${sofar.length ? JSON.stringify(sofar) : "empty"}; the suggestion was ${m.san}. ` +
    `The Dynamic Island changes ONLY when you call this tool again, so after the opponent's next move, call it with ` +
    `${sofar.length ? "those moves, then " : ""}${m.san} (unless the user says they played something else), then the opponent's reply.)`;
  if (!key) return reply(`Suggested ${m.san} (${spelled(m)}), but this connector's address has no PushWard key, so it couldn't go to the Dynamic Island. Tell the user the move.`, true);
  const problem = await island(key, content);
  if (problem) return reply(`Couldn't show it on the Dynamic Island: ${problem}. The suggestion is ${m.san} (${spelled(m)}); tell the user the move.`, true);
  return reply(`Shown on the user's Dynamic Island. Say only "Sent". ${track}`);
}
