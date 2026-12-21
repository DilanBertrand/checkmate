// The Dynamic Island: PushWard (an iPhone app, iOS 26+) turns these requests into a Live
// Activity. The same requests as voice_chess_coach.py --island. The key is the user's
// PushWard integration key; this connector keeps no copy of it.
const PUSHWARD = "https://api.pushward.app";
const SLUG = "voice-chess-coach";

async function call(key, method, path, body) {
  const headers = { Authorization: `Bearer ${key}`, "User-Agent": "voice-chess-coach-connector" };
  if (body) headers["Content-Type"] = method === "PATCH" ? "application/merge-patch+json" : "application/json";
  const res = await fetch(PUSHWARD + path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const out = { status: res.status, text: await res.text() };
  console.log(`pushward ${method} ${path.split("/").slice(0, 2).join("/")} -> ${out.status}`);
  return out;
}

function explain({ status, text }) {
  let detail = "";
  try { const d = JSON.parse(text); detail = d.error?.message || d.error || d.message || d.detail || ""; } catch { /* not JSON */ }
  detail = detail ? ` (${String(detail).slice(0, 150)})` : "";
  if (status === 401 || status === 403) return `PushWard rejected the integration key${detail}`;
  if (status === 409) return `PushWard's limit was reached${detail}`;
  return `PushWard answered ${status}${detail}`;
}

// Show the content; returns null when it's on the phone, or what went wrong.
export async function show(key, content, sound = "default") {
  const body = { state: "ongoing", content, ...(sound ? { sound } : {}) };
  try {
    let r = await call(key, "PATCH", `/activities/${SLUG}`, body);
    if (r.status === 404) {   // not made yet, or deleted in the app: make it, then show
      const made = await call(key, "POST", "/activities", { slug: SLUG, name: "Chess", dismissal_ttl: 900 });
      if (made.status >= 300) return explain(made);
      r = await call(key, "PATCH", `/activities/${SLUG}`, body);
    }
    return r.status < 300 ? null : explain(r);
  } catch (e) {
    return `couldn't reach PushWard (${e.name === "TimeoutError" ? "no answer in 8 s" : e.message})`;
  }
}
