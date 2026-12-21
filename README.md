# checkmate: a voice chess coach for your terminal

Play your own Stockfish by voice. Say "knight f3"; it prints `1. Nf3`, thinks for about a
second, then says and prints its reply (`1... Nf6`). Everything runs on your computer;
nothing is sent anywhere.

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
| `repeat`                         | says the last reply again |

Type only: `board` (prints the board), `help`, `quit`. Typed moves can also be notation:
`Nf3`, `exd5`, `O-O`, `e8=Q`, or `g1f3`.

Files that sound alike (b, d, e, g) can be said as **alpha bravo charlie delta echo foxtrot
golf hotel**: "pawn echo four".

Elo, thinking time, side and the Stockfish path are saved in `~/.voice_chess_coach.json`.
Command-line options for a single run: `--elo`, `--time`, `--color`, `--stockfish`,
`--model`, `--mic` and `--list-mics`, `--no-mic` (typing only), `--no-voice` (no speech).
See `--help` for details.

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
