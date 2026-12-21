// A remote MCP server (Streamable HTTP, stateless, JSON replies) with one tool,
// suggest_chess_move. Add it to Claude as a custom connector at
//   https://<this deployment>/mcp/<your PushWard integration key>
// The key in the address is what lets it reach your Dynamic Island; nothing else is stored.
import { suggest, TOOL } from "../lib/coach.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS = "Suggests chess moves with Stockfish for a game the user plays against a computer in another " +
  "app, and shows them on the user's Dynamic Island instead of saying them. Call suggest_chess_move each time it's " +
  "the user's turn, with the whole game so far. Don't read suggestions aloud.";

async function answer(msg, key) {
  const { id, method, params = {} } = msg || {};
  const ok = result => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (id === undefined) return null;   // a notification (or a stray reply): nothing to answer
  if (msg.jsonrpc !== "2.0" || typeof method !== "string") return err(-32600, "Invalid request");
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "chess-coach-island", title: "Chess coach (Dynamic Island)", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: [TOOL] });
    case "tools/call": {
      if (params.name !== TOOL.name) return err(-32602, `Unknown tool: ${params.name}`);
      try {
        const a = params.arguments || {};
        const r = await suggest(a, key);
        const mv = Array.isArray(a.moves) ? a.moves : [];
        console.log(`tool suggest_chess_move side=${a.side} elo=${a.elo} moves=${mv.length} last=${JSON.stringify(mv.slice(-2))} key=${key ? "yes" : "no"} error=${!!r.isError} -> ${r.text.slice(0, 90)}`);
        return ok({ content: [{ type: "text", text: r.text }], isError: r.isError });
      } catch (e) {
        return ok({ content: [{ type: "text", text: `The chess engine failed: ${e?.message || e}. Nothing was sent.` }], isError: true });
      }
    }
    default: return err(-32601, `Method not found: ${method}`);
  }
}

// GET /mcp?check: runs the whole tool on a sample game (1. e4 e5, white to play) with the
// Dynamic Island step left out, to show the engine works here. Sends nothing anywhere.
async function selfCheck(res) {
  const started = Date.now();
  let shown = null;
  try {
    const r = await suggest({ moves: ["e4", "e5"], side: "white", elo: 1500 }, "check",
      { island: async (_key, content) => { shown = content; return null; } });
    return res.status(r.isError ? 500 : 200).json({ ok: !r.isError && !!shown, wouldShow: shown, ms: Date.now() - started });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e), ms: Date.now() - started });
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" && req.query?.check !== undefined) return selfCheck(res);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Send MCP requests with POST." });
  }
  let body = req.body;
  try {
    if (Buffer.isBuffer(body)) body = body.toString("utf8");
    if (typeof body === "string") body = JSON.parse(body);
  } catch {
    return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const key = String(req.query?.key || "").trim() || null;
  const replies = Array.isArray(body) ? (await Promise.all(body.map(m => answer(m, key)))).filter(Boolean) : await answer(body, key);
  if (!replies || (Array.isArray(replies) && !replies.length)) return res.status(202).end();
  res.setHeader("Content-Type", "application/json");
  return res.status(200).send(JSON.stringify(replies));
}
