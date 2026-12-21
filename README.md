# checkmate: a voice chess coach for your terminal

Play your own Stockfish by voice. Say "knight f3"; it prints `1. Nf3`, thinks for about a
second, then says and prints its reply (`1... Nf6`). Everything runs on your computer;
nothing is sent anywhere, unless you choose to have the replies
[shown on your iPhone's Dynamic Island](#replies-on-your-dynamic-island) instead of spoken.

## On your iPhone, without a computer

`phone/` holds a version that runs in a web page on the phone itself, with Stockfish
running inside the page. iPhone web pages can't use the microphone directly, so you speak
through the keyboard: tap the box and the microphone on the iPhone keyboard once, then just
talk. Each spoken move ("knight f3") is played by itself after a short pause, with no Play
tap, and the box keeps listening for the next one. Say "I'm white" or "I'm black" to start a
game on that side. Without a tap, a move is played only if you name the piece or say
"castle", so talk nearby isn't taken for a move; what was heard is shown under the box, and
a move is played only if it matches exactly one legal move. (For no tapping at all, iPhone
Voice Control listens all the time and types into the selected box.) Your side, the Elo,
the thinking time and the game in progress are kept on the phone and in the artifact's own
storage, so nothing needs setting up again; a finished game starts a new one. The same commands work (`new game`,
`color black`, `elo 1500`, `time 2`, `undo`, `repeat`, `board`), and Settings has the same
choices plus "Speak replies" (off by default). It's kept as a private Claude artifact
named "Voice chess coach"; open it from the Claude app.

Choosing the opponent's Elo on the phone: in Settings, "Opponent's Elo" has − and +
buttons (100 at a time), a slider, and a box you can type in; a typed number applies after
a short pause, so you don't need a Return key. You can also say or type "elo 1200",
"set elo to 1200" or "level 800". The range is 400 to 3190 (400 to 2000 if the built-in
engine is playing). Stockfish's own lowest level is 1320, so below that the page asks
Stockfish for its ten best moves at a shallow depth and picks at random among those close
to the best; that level is approximate.

Where the engine comes from: the artifact may load scripts from jsDelivr but may not
download a `.wasm` file. So the page loads Stockfish 19 lite's WebAssembly base64-encoded
in a script, from the small npm package `stockfish-19-lite-wasm`. The browser checks that
script against a pinned hash, and the page checks the decoded bytes against the SHA-256 of
the official `stockfish@19.0.1` file before running them. The official loader for those
bytes, `stockfish-19-lite-single.js` (unchanged, GPL-3.0), is kept in `phone/`. (The
`stockfish` npm package itself is over 200 MB, likely more than jsDelivr will serve, which
would explain why earlier versions of the page couldn't start the engine.) On an iPhone or iPad the engine
runs in the page itself; elsewhere it runs in a background thread (`engine.js`). If both
fail, the page tries Stockfish's JavaScript build from jsDelivr and then unpkg. If nothing
starts, a small built-in engine (`builtin.js`) plays instead and the page says so; it's
far weaker than Stockfish. Each start-up is logged in the artifact's own storage
(collection `startups`) so a failure on the phone can be looked into later.

## In Claude's voice mode, with the move on your Dynamic Island

For a game against a **computer** in another app (not a site with real opponents: engine help there is
cheating, and this isn't built for it). You talk to Claude's voice mode while the chess app is in front;
Claude passes the game to a small connector, Stockfish picks your move at the Elo you chose, and it pops up
on the Dynamic Island through PushWard instead of being spoken. The code is in `connector/`.

**One-time setup**

1. Install PushWard from the App Store (it needs iOS 26 or later) and copy your integration key, which starts
   with `hlk_`.
2. In Claude, open Settings, then Connectors, and add a custom connector. Give it this address, with your key
   on the end:

   `https://chess-coach-island.vercel.app/mcp/hlk_YOUR_KEY`

   The key is part of the address, so keep the address to yourself. Claude's free plan allows one connector.

**Each game**

1. Start voice mode and say, for example, "I'm white, Elo 1500, I'm playing a computer."
2. Switch to the chess app. As the game goes, tell Claude what your opponent played ("knight f3", "e5").
3. The suggestion shows up on the Dynamic Island; play it, then say the opponent's reply. If you didn't play the
   suggestion, say what you played instead. Claude resends the whole game each time, and every move is
   checked for legality before anything is suggested.

Notes: PushWard's free plan allows 250 updates a month, one per suggestion. If a move can't be shown on the
island, Claude says it instead. `https://chess-coach-island.vercel.app/mcp?check` runs the engine on a sample
game and sends nothing, to show the connector is up. Whether voice mode keeps calling connectors with another
app in front isn't something Claude's help pages promise, so try one move before relying on it.

## Install

You need Python 3.9 or newer and Stockfish. Then:

| OS      | Install |
|---------|---------|
| macOS   | `pip install chess vosk sounddevice` (speech uses the built-in `say`) |
| Windows | `pip install chess vosk sounddevice pyttsx3` |
| Linux   | `pip install chess vosk sounddevice` and `sudo apt install espeak-ng libportaudio2` |

- **Stockfish:** the script looks for it on your PATH and in the usual places
  (Homebrew, `/usr/games`, Downloads, Program Files, WinGet...). If it can't find it, it asks
  for the path once and remembers it. Install it with `brew install stockfish`,
  `sudo apt install stockfish`, `winget install stockfish`, or from stockfishchess.org.
- **Speech model:** the first run downloads the small English Vosk model (about 40 MB) into
  `~/.cache/vosk`. After that, recognition works offline.
- **macOS:** allow your terminal to use the microphone when macOS asks.

## Run

```
python voice_chess_coach.py
```

## Talking to it

| Say (or type)                    | What happens |
|----------------------------------|--------------|
| `knight f3`, `pawn e4`           | plays the move |
| `bishop takes c6`                | capture ("takes" is optional, except for pawns) |
| `castle kingside` / `castle queenside` (also `castle short` / `castle long`) | castles |
| `knight g1 f3`                   | picks which knight when two can go there |
| `pawn e8 queen`                  | promotion (or "pawn e8 promote to queen") |
| `new game`                       | starts over |
| `color white` / `color black`    | starts a new game on that side |
| `elo 1500`                       | opponent strength (Stockfish allows 1320 to 3190) |
| `time 2`                         | engine thinking time per move, in seconds (default 1) |
| `undo`                           | takes back your last move and the reply |
| `repeat`                         | says the last reply again (or re-sends it to the Dynamic Island) |

Type only: `board` (prints the board), `help`, `quit`. Typed moves can also be notation:
`Nf3`, `exd5`, `O-O`, `e8=Q`, or `g1f3`.

Files that sound alike (b, d, e, g) can be said as **alpha bravo charlie delta echo foxtrot
golf hotel**: "pawn echo four".

Elo, thinking time, side, the Stockfish path and the Dynamic Island settings are saved in
`~/.voice_chess_coach.json` (readable only by you). Command-line options: `--elo`, `--time`,
`--color`, `--stockfish`, `--model`, `--mic` and `--list-mics`, `--no-mic` (typing only),
`--no-voice` (no speech at all), `--island` / `--no-island` and `--island-sound` (see below).
See `--help` for details.

## Replies on your Dynamic Island

With `--island`, Stockfish's reply pops up on your iPhone's Dynamic Island (and Lock Screen)
instead of being spoken. The terminal still prints it. Short prompts such as "please repeat"
are still spoken when you're talking to it; add `--no-voice` for complete silence.

1. Install **PushWard** from the App Store on an iPhone with iOS 26 or newer. It turns web
   requests into Live Activities.
2. In PushWard, open Settings and copy your integration key (it starts with `hlk_`).
3. Run `python voice_chess_coach.py --island`. Paste the key when asked (the input is hidden).
   It's saved in `~/.voice_chess_coach.json`, so you won't be asked again, and `--island`
   stays on until you run with `--no-island`. If you'd rather not save the key, set the
   `PUSHWARD_TOKEN` environment variable instead.

What the phone shows:

- **Compact island:** the move (`Nf6`; long ones are shortened to 4 characters, such as
  `Qxe7+` to `Qxe7`). The headline is the full move (`12... Nxf6+`), with the move in words
  underneath, e.g. "Knight takes F6, check · material +1".
- **The bar and percentage** are your share of the material on the board: 50% means even,
  and above 50% means you're ahead. The accent turns red when Stockfish gives check.
- **At the end of the game** it shows the result (`Won`, `Lost`, `Draw`). Quitting ends the
  Live Activity; it fades from the Lock Screen after 15 minutes.

Each update plays an alert so the island pops open. Pick the sound with
`--island-sound chime` (also `ding`, `bell`, `alert`, ...), or use `--island-sound none` to
update it without an alert.

Good to know:

- Stockfish's replies go through PushWard's servers to reach your phone. Your voice and
  the rest of the program stay on your computer.
- PushWard's free plan includes 250 Live Activity updates a month. That's one per
  Stockfish reply, so about 5 or 6 full games. If the limit is
  reached or the phone can't be reached, the terminal says so once and the game carries on.
- An undo quietly puts back the reply that's now on the board, which uses one update.

## How it avoids guessing

- python-chess keeps the board. Only a move that is legal in the current position can be
  played.
- Each turn the recognizer listens only for the moves that are legal right now, plus the
  commands. Other speech is ignored.
- A move is played only if what you said matches exactly one legal move, *and* no
  nearly-as-likely hearing means a different move. Otherwise it asks you to repeat, or asks
  which piece or which promotion you meant.
- It prints the move it understood, so if a letter was misheard you can say `undo`.
- The mic is muted while Stockfish thinks and while the computer talks, so it never hears its
  own voice.

## Troubleshooting

- **It doesn't react to my voice.** Run `--list-mics` and choose one with `--mic N`. On macOS,
  check System Settings > Privacy & Security > Microphone for your terminal app.
- **It often says "please repeat" on similar letters.** Use the NATO words above, speak at a
  steady pace, and leave a short pause after the move.
- **The model download fails** (firewalls, or Python's SSL certificates on macOS). Download
  `https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip`, unzip it next to
  the script (or anywhere, then pass `--model FOLDER`).
- **Wrong Stockfish path saved.** Run once with `--stockfish /path/to/stockfish`; the new
  path is remembered.
- **"PushWard rejected the integration key".** The saved key is forgotten; run with `--island`
  again and paste the current key from PushWard's Settings.
- **Nothing appears on the iPhone.** Check that Live Activities are allowed for PushWard
  (Settings > PushWard) and that the app was opened at least once after installing.
