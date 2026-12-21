// Runs Stockfish 19 lite in a background thread for app.js. The page downloads and checks
// the engine's bytes itself and passes them as a blob: address after the "#"; Stockfish's
// own loader (stockfish-19-lite-single.js, beside this file) reads the address from there.
self.addEventListener("unhandledrejection", e => postMessage("startup error: " + (e.reason?.message || e.reason)));
self.addEventListener("error", e => postMessage("startup error: " + (e.message || "the engine stopped")));
try {
  importScripts("stockfish-19-lite-single.js");
} catch (e) {
  postMessage("startup error: couldn't load the engine's loader");
}
