// Runs Stockfish (the JavaScript build, from jsDelivr) in a background thread for app.js.
self.addEventListener("unhandledrejection", e => postMessage("startup error: " + (e.reason?.message || e.reason)));
try {
  importScripts("https://cdn.jsdelivr.net/npm/stockfish@19.0.2/bin/stockfish-19-asm.js");
} catch (e) {
  postMessage("startup error: couldn't download the engine");
}
