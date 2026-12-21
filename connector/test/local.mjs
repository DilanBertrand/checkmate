// Local checks: the engine, the tool, the MCP answers and the PushWard requests (with a
// stand-in for PushWard). Run: npm test
import { Chess } from "chess.js";
import { bestMove } from "../lib/engine.js";
import { suggest } from "../lib/coach.js";
import { show } from "../lib/island.js";
import handler from "../api/mcp.js";

let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) fails++; };
const legal = (uci, moves) => { const g = new Chess(); moves.forEach(m => g.move(m)); return g.moves({ verbose: true }).some(m => m.lan === uci); };

// ---- engine
let t = Date.now();
const first = await bestMove([], 1500);
check(`engine answers (${Date.now() - t} ms, first start included): ${first}`, legal(first, []));
t = Date.now();
const strong = await bestMove(["e2e4", "e7e5", "g1f3", "b8c6"], 3190);
check(`full strength (${Date.now() - t} ms): ${strong}`, legal(strong, ["e4", "e5", "Nf3", "Nc6"]));
const weak = await bestMove(["e2e4"], 600);
check(`Elo 600: ${weak}`, legal(weak, ["e4"]));
const mate = await bestMove(["e2e4", "e7e5", "f1c4", "b8c6", "d1h5", "g8f6"], 3190);
check(`finds mate in one: ${mate}`, mate === "h5f7");

// ---- the tool, with a stand-in island
const sent = [];
const island = async (key, content) => { sent.push({ key, content }); return null; };
let r = await suggest({ moves: [], side: "white" }, "hlk_test", { island });
check("white's first move is sent", !r.isError && r.text.startsWith("Shown on the user's Dynamic Island. Say only \"Sent\".") && sent.at(-1).content.state.startsWith("Play "), JSON.stringify(r));
console.log("     island:", JSON.stringify(sent.at(-1).content));
r = await suggest({ moves: ["1. e4", "e5", "2. Nf3", "Nc6"], side: "white", elo: 2000 }, "hlk_test", { island });
check("move numbers are ignored", !r.isError && sent.at(-1).content.subtitle.includes("move 3 · Elo 2000"), JSON.stringify([r, sent.at(-1)]));
r = await suggest({ moves: ["pawn e4", "knight c6", "knight f3"], side: "black" }, "hlk_test", { island });
check("moves as said", !r.isError, JSON.stringify(r));
r = await suggest({ moves: ["e4"], side: "white" }, "hlk_test", { island });
check("opponent's turn", !r.isError && r.text.startsWith("It's the opponent's turn (last move e4)"), r.text);
r = await suggest({ moves: [], side: "black" }, "hlk_test", { island });
check("black waits for white", r.text.startsWith("It's the opponent's turn,"), r.text);
const before = sent.length;
r = await suggest({ moves: ["e4", "e5", "Ke3"], side: "black" }, "hlk_test", { island });
check("illegal move: nothing sent", r.isError && sent.length === before && r.text.startsWith('Move 3, "Ke3" (the opponent\'s), isn\'t a legal move there after 1. e4 e5.'), r.text);
r = await suggest({ moves: ["e4", "e5", "blah"], side: "white" }, "hlk_test", { island });
check("unreadable move", r.isError && r.text.includes("isn't a move I can read"), r.text);
r = await suggest({ moves: ["f3", "e5", "g4", "Qh4"], side: "white" }, "hlk_test", { island });
check("game over", r.text.startsWith("The game is over: checkmate, black won."), r.text);
r = await suggest({ moves: [], side: "white" }, null, { island });
check("no key: the move is given to Claude", r.isError && /^Suggested \S+ \(/.test(r.text), r.text);
r = await suggest({ moves: [], side: "white" }, "hlk_bad", { island: async () => "PushWard rejected the integration key" });
check("PushWard refusal: the move is given to Claude", r.isError && r.text.startsWith("Couldn't show it on the Dynamic Island: PushWard rejected"), r.text);
r = await suggest({ moves: [], side: "green" }, "hlk_test", { island });
check("bad side", r.isError, r.text);

// ---- PushWard requests (fetch replaced)
const calls = [];
const realFetch = globalThis.fetch;
let replies = [404, 201, 200];
globalThis.fetch = async (url, init) => { calls.push({ url, method: init.method, auth: init.headers.Authorization, type: init.headers["Content-Type"], body: init.body && JSON.parse(init.body) }); const s = replies.shift(); return { status: s, text: async () => s === 401 ? '{"error":"invalid key"}' : "{}" }; };
let problem = await show("hlk_abc", { template: "generic", state: "Play e4" });
check("island: made, then shown", problem === null && calls.map(c => `${c.method} ${c.url}`).join(" | ") ===
  "PATCH https://api.pushward.app/activities/voice-chess-coach | POST https://api.pushward.app/activities | PATCH https://api.pushward.app/activities/voice-chess-coach"
  && calls[0].auth === "Bearer hlk_abc" && calls[0].type === "application/merge-patch+json" && calls[0].body.state === "ongoing" && calls[0].body.sound === "default", JSON.stringify(calls));
replies = [401];
problem = await show("hlk_abc", { state: "x" });
check("island: bad key explained", problem === "PushWard rejected the integration key (invalid key)", problem);
globalThis.fetch = realFetch;

// ---- MCP over HTTP (Vercel-style req/res)
async function post(body, query = { key: "hlk_test" }) {
  const out = { status: 0, headers: {}, body: "" };
  const res = {
    setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; },
    status(s) { out.status = s; return this; },
    json(v) { out.body = JSON.stringify(v); return this; },
    send(v) { out.body = v; return this; },
    end() { return this; },
  };
  await handler({ method: "POST", body, query }, res);
  return { ...out, json: out.body ? JSON.parse(out.body) : null };
}
let h = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
check("initialize", h.status === 200 && h.json.result.protocolVersion === "2025-06-18" && h.json.result.capabilities.tools, h.body);
h = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
check("notification gets 202", h.status === 202, String(h.status));
h = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
check("tools/list", h.json.result.tools.length === 1 && h.json.result.tools[0].name === "suggest_chess_move", h.body);
h = await post(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "suggest_chess_move", arguments: { moves: ["e4", "e5", "Ke3"], side: "black" } } }));
check("tools/call (illegal move, body as text)", h.json.result.isError === true && h.json.result.content[0].text.startsWith("Move 3"), h.body);
h = await post({ jsonrpc: "2.0", id: 4, method: "nope" });
check("unknown method", h.json.error.code === -32601, h.body);
const getRes = { status(s) { this.s = s; return this; }, setHeader() {}, json() { return this; } };
await handler({ method: "GET", query: {} }, getRes);
check("GET refused", getRes.s === 405);
const savedFetch = globalThis.fetch;
let fetched = false;
globalThis.fetch = async () => { fetched = true; throw new Error("the self-check must not fetch"); };
const checkRes = { status(s) { this.s = s; return this; }, setHeader() {}, json(v) { this.v = v; return this; } };
await handler({ method: "GET", query: { check: "" } }, checkRes);
globalThis.fetch = savedFetch;
check("GET ?check runs the tool without PushWard", checkRes.s === 200 && checkRes.v.ok && /^Play /.test(checkRes.v.wouldShow.state) && !fetched, JSON.stringify(checkRes.v));

console.log(fails ? `${fails} FAILED` : "ALL OK");
process.exit(fails ? 1 : 0);
