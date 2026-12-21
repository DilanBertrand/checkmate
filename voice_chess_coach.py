#!/usr/bin/env python3
"""Voice chess coach: play your local Stockfish by voice from the terminal.

Run:   python voice_chess_coach.py          (python voice_chess_coach.py --help for options)

Say moves like "knight f3", "pawn e4", "bishop takes c6", "castle kingside".
Say or type:  new game | color white | color black | elo 1500 | time 1.5 | undo | repeat
Type only:    board | help | quit       (any move can also be typed: Nf3, exd5, O-O, g1f3)

Speech recognition is offline (Vosk). Each turn it listens only for the moves that are
legal right now plus the commands, and a move is played only when what was heard maps
to exactly one legal move and no close runner-up hearing means something else;
otherwise it asks you to repeat. Speech output uses the OS voice: `say` on macOS,
espeak-ng on Linux, SAPI (pyttsx3) on Windows.

With --island, Stockfish's replies pop up on your iPhone's Dynamic Island (a Live
Activity sent through the PushWard app) instead of being spoken.
"""

from __future__ import annotations

import argparse
import contextlib
import functools
import getpass
import itertools
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass, replace
from pathlib import Path

try:
    import chess
    import chess.engine
except ImportError:
    sys.exit("python-chess is not installed. Run:  pip install chess")

SCRIPT_DIR = Path(__file__).resolve().parent
CONFIG_PATH = Path.home() / ".voice_chess_coach.json"
MODEL_NAME = "vosk-model-small-en-us-0.15"  # small model: supports a restricted chess vocabulary
MODEL_URL = f"https://alphacephei.com/vosk/models/{MODEL_NAME}.zip"
MODEL_HOME = Path.home() / ".cache" / "vosk"

DEFAULT_ELO = 1500
DEFAULT_THINK = 1.0     # engine seconds per move
ALTERNATIVES = 5        # how many hearings the recognizer reports per utterance
CLOSE_CALL = 4.0        # a runner-up hearing this close to the best one that means something else -> repeat
ECHO_GUARD = 0.35       # seconds the mic stays muted after the computer stops talking

PUSHWARD_URL = os.environ.get("PUSHWARD_URL", "https://api.pushward.app")
ISLAND_SLUG = "voice-chess-coach"   # the one Live Activity this script updates
ISLAND_SOUNDS = ["default", "chime", "alert", "success", "warning", "bell", "ding", "buzz", "notification", "none"]

HELP = """\
Moves     say or type: knight f3 | pawn e4 | bishop takes c6 | castle kingside
          two pieces can go there: knight g1 f3     promotion: pawn e8 queen
          letters that sound alike can be said as alpha bravo charlie delta echo foxtrot golf hotel
          typed moves may also be SAN (Nf3, exd5, O-O, e8=Q) or UCI (g1f3)
Commands  say or type: new game | color white | color black | elo 1500 | time 1.5 | undo | repeat
          type only:   board | help | quit"""


def out(*parts: object) -> None:
    print(*parts, flush=True)


# --------------------------------------------------------------------------- words

PIECES = {
    "king": chess.KING, "kings": chess.KING, "king's": chess.KING,
    "queen": chess.QUEEN, "queens": chess.QUEEN, "queen's": chess.QUEEN,
    "rook": chess.ROOK, "rooks": chess.ROOK,
    "bishop": chess.BISHOP, "bishops": chess.BISHOP,
    "knight": chess.KNIGHT, "knights": chess.KNIGHT, "night": chess.KNIGHT, "horse": chess.KNIGHT,
    "pawn": chess.PAWN, "pawns": chess.PAWN,
}
NATO = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
FILES = {letter: i for i, letter in enumerate("abcdefgh")}
FILES.update({word: i for i, word in enumerate(NATO)})
FILES["fox"] = 5
RANK_NAMES = ["one", "two", "three", "four", "five", "six", "seven", "eight"]
RANKS = {word: i for i, word in enumerate(RANK_NAMES)}
RANKS.update({str(i + 1): i for i in range(8)})
CAPTURE = {"takes", "take", "captures", "capture", "x"}
CASTLE = {"castle", "castles", "castling", "castled"}
KINGSIDE = {"kingside", "short"}
QUEENSIDE = {"queenside", "long"}
PROMOTE = {"promote", "promotes", "promotion", "promoting", "promoted", "equals", "becomes"}
# "to" is never needed; "two" might be a misheard "to", so both readings are tried.
FILLER = {"to", "too", "on", "from", "at", "the", "square", "side", "check", "mate",
          "checkmate", "move", "my", "please", "and", "with"}

SMALL_NUMBERS = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen "
    "fourteen fifteen sixteen seventeen eighteen nineteen".split())}
SMALL_NUMBERS["oh"] = 0
TENS = {w: 10 * (i + 2) for i, w in enumerate(
    "twenty thirty forty fifty sixty seventy eighty ninety".split())}


def normalize(text: str) -> list[str]:
    """Lowercase words with punctuation removed ("King-side, e4!" -> king side e4)."""
    text = re.sub(r"[^a-z0-9.'\s]", " ", text.lower().replace("-", " "))
    return [w.strip(".'") for w in text.split() if w.strip(".'")]


def words_to_number(words: list[str]) -> float | None:
    """'1500', 'fifteen hundred', 'one five zero zero', 'twelve fifty', 'zero point five'."""
    if not words:
        return None
    if len(words) == 1:
        try:
            return float(words[0])
        except ValueError:
            pass
    if "point" in words:
        i = words.index("point")
        whole = words_to_number(words[:i]) if i else 0
        digits = [SMALL_NUMBERS.get(w) for w in words[i + 1:]]
        if whole is None or not digits or any(d is None or d > 9 for d in digits):
            return None
        return whole + float("0." + "".join(map(str, digits)))
    if any(w not in SMALL_NUMBERS and w not in TENS and w not in ("hundred", "thousand") for w in words):
        return None
    if len(words) > 1 and all(SMALL_NUMBERS.get(w, 99) <= 9 for w in words):
        return int("".join(str(SMALL_NUMBERS[w]) for w in words))  # digit by digit
    if "hundred" in words or "thousand" in words:
        total = current = 0
        for w in words:
            if w == "hundred":
                current = (current or 1) * 100
            elif w == "thousand":
                total, current = total + (current or 1) * 1000, 0
            else:
                current += SMALL_NUMBERS.get(w, 0) + TENS.get(w, 0)
        return total + current
    groups, i = [], 0  # "twelve fifty" -> [12, 50] -> 1250
    while i < len(words):
        value = SMALL_NUMBERS.get(words[i], TENS.get(words[i]))
        if words[i] in TENS and i + 1 < len(words) and 1 <= SMALL_NUMBERS.get(words[i + 1], 0) <= 9:
            value += SMALL_NUMBERS[words[i + 1]]
            i += 1
        groups.append(value)
        i += 1
    if len(groups) == 1:
        return groups[0]
    if len(groups) == 2 and groups[0] >= 10 and groups[1] < 100:
        return groups[0] * 100 + groups[1]
    return None


def parse_command(words: list[str]):
    """Return (name, value) for a command, or None if the words are not a command."""
    if not words:
        return None
    joined, first, rest = " ".join(words), words[0], words[1:]
    if joined in ("new game", "newgame", "restart"):
        return ("new", None)
    if first in ("color", "colour", "play") and rest and rest[-1] in ("white", "black") and len(rest) <= 2:
        return ("color", chess.WHITE if rest[-1] == "white" else chess.BLACK)
    if first in ("elo", "rating", "level", "strength"):
        return ("elo", words_to_number(rest))
    if first in ("time", "think") and rest:
        while rest and rest[-1] in ("seconds", "second", "secs", "sec", "s", "per", "move"):
            rest = rest[:-1]
        return ("time", words_to_number(rest))
    if joined in ("undo", "take back", "takeback", "take it back", "take that back"):
        return ("undo", None)
    if joined in ("repeat", "say again", "again", "say that again", "repeat that"):
        return ("repeat", None)
    if joined in ("board", "show board", "print board"):
        return ("board", None)
    if joined in ("help", "commands"):
        return ("help", None)
    if joined in ("quit", "exit", "q", "bye"):
        return ("quit", None)
    return None


# --------------------------------------------------------------------------- moves

@dataclass(frozen=True)
class MoveSpec:
    """What the player said about a move. None means 'not said'."""
    piece: int | None
    to_square: int | None = None
    from_file: int | None = None
    from_rank: int | None = None
    capture: bool = False
    promotion: int | None = None
    castle: int | None = None        # chess.KING / chess.QUEEN side
    is_castle: bool = False


def lex(words: list[str]):
    """Turn words into tokens, or None if a word is not part of a move."""
    tokens = []
    for w in words:
        if w in FILLER:
            continue
        if w in PIECES:
            tokens.append(("piece", PIECES[w]))
        elif w in CAPTURE:
            tokens.append(("capture", None))
        elif w in CASTLE:
            tokens.append(("castle", None))
        elif w in KINGSIDE:
            tokens.append(("side", chess.KING))
        elif w in QUEENSIDE:
            tokens.append(("side", chess.QUEEN))
        elif w in PROMOTE:
            tokens.append(("promote", None))
        elif w == "two":
            tokens.append(("rank", 1, "maybe 'to'"))
        elif w in RANKS:
            tokens.append(("rank", RANKS[w]))
        elif w in FILES:
            tokens.append(("file", FILES[w]))
        elif re.fullmatch(r"[a-h][1-8]", w):
            tokens += [("file", FILES[w[0]]), ("rank", RANKS[w[1]])]
        else:
            return None
    return tokens


def parse_tokens(tokens) -> MoveSpec | None:
    """Strict grammar: [piece] [from-file] [from-rank] [takes] file rank [promote] [piece]."""
    if any(t[0] == "castle" for t in tokens):
        sides = set()
        for t in tokens:
            if t[0] == "side" or (t[0] == "piece" and t[1] in (chess.KING, chess.QUEEN)):
                sides.add(t[1])
            elif t[0] != "castle":
                return None
        return None if len(sides) > 1 else MoveSpec(None, castle=next(iter(sides), None), is_castle=True)
    toks = list(tokens)
    piece = toks.pop(0)[1] if toks and toks[0][0] == "piece" else None
    promotion = None
    if toks and toks[-1][0] == "piece":
        promotion = toks.pop()[1]
        if promotion in (chess.KING, chess.PAWN):
            return None
    if toks and toks[-1][0] == "promote":
        toks.pop()
    if len(toks) < 2 or toks[-2][0] != "file" or toks[-1][0] != "rank":
        return None
    to_square = chess.square(toks[-2][1], toks[-1][1])
    del toks[-2:]
    capture = bool(toks) and toks[-1][0] == "capture"
    if capture:
        toks.pop()
    from_rank = toks.pop()[1] if toks and toks[-1][0] == "rank" else None
    from_file = toks.pop()[1] if toks and toks[-1][0] == "file" else None
    if toks:
        return None
    return MoveSpec(piece, to_square, from_file, from_rank, capture, promotion)


def spoken_specs(words: list[str]) -> list[MoveSpec]:
    """Every reading of the words that fits the move grammar ('two' may also mean 'to')."""
    tokens = lex(words)
    if tokens is None:
        return []
    optional = [i for i, t in enumerate(tokens) if len(t) > 2][:4]
    specs = []
    for drop in itertools.product((False, True), repeat=len(optional)):
        skip = {i for i, d in zip(optional, drop) if d}
        spec = parse_tokens([t[:2] for i, t in enumerate(tokens) if i not in skip])
        if spec and spec not in specs:
            specs.append(spec)
    return specs


SAN_RE = re.compile(r"([NBRQK])?([a-h])?([1-8])?[-x:]?([a-h][1-8])(?:=?([NBRQnbrq]))?[+#!?]*")


def typed_specs(text: str) -> list[MoveSpec] | None:
    """Readings of typed notation (O-O, SAN, UCI). None if it isn't notation."""
    t = text.strip()
    if re.fullmatch(r"[oO0]-[oO0][+#]?", t):
        return [MoveSpec(None, castle=chess.KING, is_castle=True)]
    if re.fullmatch(r"[oO0]-[oO0]-[oO0][+#]?", t):
        return [MoveSpec(None, castle=chess.QUEEN, is_castle=True)]
    uci = re.fullmatch(r"([a-h][1-8])-?([a-h][1-8])([qrbn])?", t.lower())
    if uci:
        frm = chess.parse_square(uci[1])
        promo = chess.PIECE_SYMBOLS.index(uci[3]) if uci[3] else None
        return [MoveSpec(None, chess.parse_square(uci[2]), chess.square_file(frm),
                         chess.square_rank(frm), promotion=promo)]
    variants = [t]
    if t[:1] in ("n", "b", "r", "q", "k") and len(t) > 2:
        variants.append(t[0].upper() + t[1:])  # "nf3" -> "Nf3"; "bc4" could be either
    specs = []
    for v in variants:
        m = SAN_RE.fullmatch(v)
        if m:
            piece = chess.PIECE_SYMBOLS.index(m[1].lower()) if m[1] else chess.PAWN
            promo = chess.PIECE_SYMBOLS.index(m[5].lower()) if m[5] else None
            specs.append(MoveSpec(piece, chess.parse_square(m[4]),
                                  FILES[m[2]] if m[2] else None, RANKS[m[3]] if m[3] else None,
                                  "x" in v or ":" in v, promo))
    return specs or None


def matching_moves(board: chess.Board, spec: MoveSpec) -> list[chess.Move]:
    """Legal moves consistent with everything the player said. Unsaid details match anything,
    except that a pawn only captures when the player said 'takes'."""
    found = []
    for move in board.legal_moves:
        if spec.is_castle:
            if board.is_castling(move) and (
                    spec.castle is None or board.is_kingside_castling(move) == (spec.castle == chess.KING)):
                found.append(move)
            continue
        piece = board.piece_type_at(move.from_square)
        if spec.piece is not None and piece != spec.piece:
            continue
        if move.to_square != spec.to_square:
            continue
        if spec.from_file is not None and chess.square_file(move.from_square) != spec.from_file:
            continue
        if spec.from_rank is not None and chess.square_rank(move.from_square) != spec.from_rank:
            continue
        capture = board.is_capture(move)
        if spec.capture and not capture:
            continue
        if piece == chess.PAWN and capture and not spec.capture and spec.from_file is None:
            continue
        if spec.promotion is not None and move.promotion != spec.promotion:
            continue
        found.append(move)
    return found


@dataclass
class Reading:
    status: str                  # "move", "unclear", "need piece", "illegal", "ambiguous"
    moves: list[chess.Move]


def read_move(board: chess.Board, text: str, typed: bool) -> Reading:
    """Turn what the player said or typed into exactly one legal move, or say why not.
    Every reading of the words is tried; the move is played only if all readings
    that fit the position agree on one legal move."""
    specs = typed_specs(text) if typed else None
    if not specs:
        specs = spoken_specs(normalize(text))
        if any(s.piece is None and not s.is_castle for s in specs):
            if not typed:  # a dropped word could have been the piece: don't assume a pawn
                return Reading("need piece", [])
            specs = [replace(s, piece=chess.PAWN) if s.piece is None and not s.is_castle else s
                     for s in specs]  # typed "e4" means a pawn, as in notation
    if not specs:
        return Reading("unclear", [])
    moves: list[chess.Move] = []
    for spec in specs:
        moves += [m for m in matching_moves(board, spec) if m not in moves]
    if not moves:
        return Reading("illegal", [])
    return Reading("move" if len(moves) == 1 else "ambiguous", moves)


def strip_unknown(words: list[str]) -> list[str]:
    """Drop unrecognized sounds before and after the words."""
    while words and words[0] == "[unk]":
        words = words[1:]
    while words and words[-1] == "[unk]":
        words = words[:-1]
    return words


def say_square(square: int) -> str:
    return chess.square_name(square).upper()


def move_words(board: chess.Board, move: chess.Move) -> str:
    """Spoken form of a move about to be played, e.g. 'knight takes F3, check'."""
    if board.is_castling(move):
        text = "castles kingside" if board.is_kingside_castling(move) else "castles queenside"
    else:
        piece = board.piece_type_at(move.from_square)
        words = [chess.piece_name(piece)]
        if any(m.to_square == move.to_square and m.from_square != move.from_square
               and board.piece_type_at(m.from_square) == piece for m in board.legal_moves):
            words.append("from " + say_square(move.from_square))
        if board.is_capture(move):
            words.append("takes")
        words.append(say_square(move.to_square))
        if move.promotion:
            words.append("promotes to " + chess.piece_name(move.promotion))
        text = " ".join(words)
    board.push(move)
    suffix = ", checkmate" if board.is_checkmate() else ", check" if board.is_check() else ""
    board.pop()
    return text + suffix


def numbered_san(board: chess.Board, move: chess.Move) -> str:
    dots = "." if board.turn == chess.WHITE else "..."
    return f"{board.fullmove_number}{dots} {board.san(move)}"


def board_text(board: chess.Board, orientation: bool) -> str:
    ranks = range(7, -1, -1) if orientation == chess.WHITE else range(8)
    files = list(range(8)) if orientation == chess.WHITE else list(range(7, -1, -1))
    rows = []
    for r in ranks:
        cells = (board.piece_at(chess.square(f, r)) for f in files)
        rows.append(f"{r + 1}  " + " ".join(p.symbol() if p else "." for p in cells))
    rows.append("   " + " ".join("abcdefgh"[f] for f in files))
    return "\n".join(rows)


# --------------------------------------------------------------------------- recognizer vocabulary

def _square_words(square: int, nato: bool = False) -> str:
    file = chess.square_file(square)
    return f"{NATO[file] if nato else 'abcdefgh'[file]} {RANK_NAMES[chess.square_rank(square)]}"


def move_phrases(board: chess.Board) -> list[str]:
    """Ways to say each legal move. The recognizer builds a small language model from
    these, so each turn it listens for the moves that are legal right now (plus the
    commands) and everything else comes back as [unk]."""
    phrases = []
    for move in board.legal_moves:
        if board.is_castling(move):
            side = "king" if board.is_kingside_castling(move) else "queen"
            length = "short" if side == "king" else "long"
            phrases += [f"castle {side} side", f"castles {side} side", f"{side} side castle",
                        f"castle {length}", f"castles {length}", "castle", "castles",
                        f"king {_square_words(move.to_square)}"]
            continue
        piece = chess.piece_name(board.piece_type_at(move.from_square))
        capture = board.is_capture(move)
        endings = [""]
        if move.promotion:
            new = chess.piece_name(move.promotion)
            endings += [f" {new}", f" promote to {new}", f" promotes to {new}", f" equals {new}"]
        if board.gives_check(move):
            endings += [e + " check" for e in endings]
        for nato in (False, True):
            to, start = _square_words(move.to_square, nato), _square_words(move.from_square, nato)
            heads = [piece, f"{piece} {start}", f"{piece} {start.split()[0]}", f"{piece} from {start}"]
            for head in heads:
                if not capture:
                    links = ["", " to"]
                elif piece == "pawn" and head == piece:
                    links = [" takes", " captures"]
                else:
                    links = ["", " takes", " captures"]
                phrases += [f"{head}{link} {to}{end}" for link in links for end in endings]
    return phrases


@functools.lru_cache(maxsize=None)
def command_phrases() -> tuple[str, ...]:
    phrases = ["new game", "color white", "color black", "play white", "play black",
               "undo", "take back", "repeat", "say again"]
    for elo in range(1300, 3250, 50):
        hundreds, rest = divmod(elo, 100)
        thousands, rest_of_thousand = divmod(elo, 1000)
        tail = " " + _num_words(rest) if rest else ""
        names = [_num_words(hundreds) + " hundred" + tail,
                 _num_words(thousands) + " thousand"
                 + (" " + _num_words(rest_of_thousand // 100) + " hundred" if rest_of_thousand >= 100 else "")
                 + tail,
                 " ".join(_num_words(int(d)) for d in str(elo))]
        if rest:
            names.append(_num_words(hundreds) + tail)
        phrases += [f"elo {n}" for n in names]
    for seconds in ("one", "two", "three", "four", "five", "ten", "zero point five", "one point five",
                    "two point five", "zero point two"):
        phrases += [f"time {seconds}", f"time {seconds} seconds"]
    return tuple(phrases)


def _num_words(n: int) -> str:
    small = list(SMALL_NUMBERS)[:20]
    if n < 20:
        return small[n]
    return list(TENS)[n // 10 - 2] + (" " + small[n % 10] if n % 10 else "")


# --------------------------------------------------------------------------- speech out

class Speaker:
    """Blocking text-to-speech with the simplest reliable voice on each OS."""

    def __init__(self, enabled: bool = True):
        self.command: list[str] | None = None
        self.engine = None
        if not enabled:
            return
        if sys.platform == "darwin" and shutil.which("say"):
            self.command = ["say"]
        elif sys.platform == "win32":
            try:
                import pyttsx3
                self.engine = pyttsx3.init()
            except Exception:
                if shutil.which("powershell"):
                    self.command = ["powershell"]
        else:
            for cmd in (["espeak-ng"], ["espeak"], ["spd-say", "-w"]):
                if shutil.which(cmd[0]):
                    self.command = cmd
                    break
        if not self.command and not self.engine:
            out("(No text-to-speech found, replies are printed only. "
                + ("Install espeak-ng." if sys.platform.startswith("linux") else "pip install pyttsx3") + ")")

    def speak(self, text: str) -> None:
        try:
            if self.engine is not None:
                self.engine.say(text)
                self.engine.runAndWait()
            elif self.command == ["powershell"]:
                safe = text.replace("'", "''")
                subprocess.run(["powershell", "-NoProfile", "-Command",
                                "Add-Type -AssemblyName System.Speech; (New-Object "
                                f"System.Speech.Synthesis.SpeechSynthesizer).Speak('{safe}')"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            elif self.command:
                subprocess.run(self.command + [text], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass


# --------------------------------------------------------------------------- Dynamic Island

PIECE_VALUES = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9}


def material(board: chess.Board, color: bool) -> int:
    return sum(len(board.pieces(piece, color)) * value for piece, value in PIECE_VALUES.items())


def compact_san(san: str) -> str:
    """A move in at most 4 characters, for the Dynamic Island's small left ear."""
    text = san
    for drop in "+#x=":
        if len(text) <= 4:
            return text
        text = text.replace(drop, "")
    if len(text) <= 4:
        return text
    if text.startswith("O-O-O"):
        return "OOO"
    piece = text[0] if text[0] in "NBRQK" else ""
    return piece + re.findall(r"[a-h][1-8]", text)[-1]


class Island:
    """Shows Stockfish's replies on the iPhone's Dynamic Island and Lock Screen.

    PushWard (an iOS app) turns HTTP requests into a Live Activity. Requests are sent
    from a background thread so a slow network never holds up the game.
    """

    def __init__(self, token: str, sound: str):
        self.token = token
        self.sound = None if sound == "none" else sound
        self.jobs: queue.Queue = queue.Queue()
        self.last_content: dict | None = None
        self.live = False            # an ongoing Live Activity is on the phone
        self.problem: str | None = None
        self.thread = threading.Thread(target=self._send_loop, daemon=True)

    # ---- HTTP
    def _call(self, method: str, path: str, body: dict | None = None) -> tuple[int, str]:
        url = PUSHWARD_URL.rstrip("/") + path
        headers = {"Authorization": f"Bearer {self.token}", "User-Agent": "voice-chess-coach"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/merge-patch+json" if method == "PATCH" else "application/json"
        try:
            import requests  # comes with vosk; has its own certificates, which macOS Pythons may lack
        except ImportError:
            requests = None
        if requests is not None:
            reply = requests.request(method, url, data=data, headers=headers, timeout=10)
            return reply.status_code, reply.text
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=10) as reply:
                return reply.status, reply.read().decode(errors="replace")
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode(errors="replace")

    @staticmethod
    def _explain(status: int, text: str) -> str:
        detail = None
        with contextlib.suppress(ValueError, AttributeError):
            data = json.loads(text)
            detail = data.get("error") or data.get("message") or data.get("detail")
            if isinstance(detail, dict):
                detail = detail.get("message")
        detail = f" ({str(detail)[:150]})" if detail else ""
        if status in (401, 403):
            return f"PushWard rejected the integration key{detail}"
        if status == 409:
            return f"PushWard limit reached{detail}"
        return f"PushWard answered {status}{detail}"

    def _create(self) -> tuple[int, str]:
        # Idempotent; the activity starts out ended. A finished game stays on the Lock Screen 15 min.
        return self._call("POST", "/activities", {"slug": ISLAND_SLUG, "name": "Chess", "dismissal_ttl": 900})

    def connect(self) -> str | None:
        """Check the key and create the Live Activity. Returns a problem, or None."""
        try:
            status, text = self._create()
        except OSError as error:
            return f"couldn't reach PushWard ({error})"
        if status >= 300:
            return self._explain(status, text)
        self.thread.start()
        return None

    def _send_loop(self) -> None:
        while True:
            body = self.jobs.get()
            if body is None:
                return
            path = f"/activities/{ISLAND_SLUG}"
            try:
                status, text = self._call("PATCH", path, body)
                if status == 404:  # deleted in the app meanwhile: make it again
                    self._create()
                    status, text = self._call("PATCH", path, body)
                problem = None if status < 300 else self._explain(status, text)
            except OSError as error:
                problem = f"couldn't reach PushWard ({type(error).__name__})"
            if problem and problem != self.problem:
                out(f"(Dynamic Island: {problem})")
            elif self.problem and not problem:
                out("(Dynamic Island: working again)")
            self.problem = problem

    # ---- what the game calls
    def show(self, headline: str, detail: str, compact: str, board: chess.Board, user_color: bool,
             icon: str, urgent: bool = False, alert: bool = True) -> None:
        """Update the Live Activity; with an alert it pops open on the Dynamic Island."""
        mine, theirs = material(board, user_color), material(board, not user_color)
        balance = mine - theirs
        self.last_content = {
            "template": "generic",
            "progress": round(mine / (mine + theirs), 3) if mine + theirs else 0.5,  # your share of the material
            "state": headline,
            "subtitle": f"{detail} · material {'even' if balance == 0 else f'{balance:+d}'}",
            "icon": icon,
            "compact_label": compact[:4],
            "accent_color": "red" if urgent else "blue",
        }
        self.repeat(alert)

    def repeat(self, alert: bool = True) -> None:
        if self.last_content:
            body = {"state": "ongoing", "content": self.last_content}
            if alert and self.sound:
                body["sound"] = self.sound
            self.jobs.put(body)
            self.live = True

    def close(self, wait: float = 3.0) -> None:
        """End the Live Activity (it fades from the Lock Screen) and send what's queued."""
        if not self.thread.is_alive():
            return
        if self.live and self.last_content:
            self.jobs.put({"state": "ended", "content": self.last_content})
        self.jobs.put(None)
        self.thread.join(wait)


def ask_pushward_key() -> str | None:
    out("To show replies on your Dynamic Island, install PushWard on your iPhone (iOS 26+), "
        "open it and copy the integration key from Settings.")
    try:
        key = getpass.getpass("PushWard integration key (typing is hidden; Enter to skip): ").strip()
    except (EOFError, KeyboardInterrupt):
        out()
        return None
    return key or None


def start_island(args, config: dict) -> Island | None:
    """Turn on Dynamic Island replies, or explain why not and fall back to speaking them."""
    from_env = os.environ.get("PUSHWARD_TOKEN", "").strip()
    token = from_env or config.get("pushward_token")
    asked = not token
    if asked:
        token = ask_pushward_key()
        if not token:
            out("No PushWard key; replies will be spoken.")
            return None
    island = Island(token, args.island_sound)
    problem = island.connect()
    if problem:
        out(f"Dynamic Island is off: {problem}. Replies will be spoken.")
        if problem.startswith("PushWard rejected") and not from_env and config.pop("pushward_token", None):
            save_config(config)  # ask again next time
        return None
    if asked:
        config["pushward_token"] = token
        save_config(config)
    return island


# --------------------------------------------------------------------------- speech in

@contextlib.contextmanager
def quiet_stderr():
    """Hide the ALSA warnings PortAudio prints on Linux when it starts."""
    if not sys.platform.startswith("linux"):
        yield
        return
    try:
        fd = sys.stderr.fileno()
        saved = os.dup(fd)
    except (AttributeError, OSError, ValueError):
        yield
        return
    try:
        with open(os.devnull, "w") as devnull:
            os.dup2(devnull.fileno(), fd)
            yield
    finally:
        os.dup2(saved, fd)
        os.close(saved)


def find_model(explicit: str | None) -> Path:
    """Use --model, a copy next to this script, or ~/.cache/vosk; download it the first time."""
    if explicit:
        path = Path(explicit).expanduser()
        if not (path / "am").is_dir() and (path / MODEL_NAME).is_dir():
            path = path / MODEL_NAME
        return path
    homes = [SCRIPT_DIR, Path.cwd(), MODEL_HOME, Path.home() / "AppData/Local/vosk", Path("/usr/share/vosk")]
    for home in homes:
        if (home / MODEL_NAME / "am").is_dir():
            return home / MODEL_NAME
    import requests  # installed with vosk
    MODEL_HOME.mkdir(parents=True, exist_ok=True)
    part = MODEL_HOME / (MODEL_NAME + ".zip.part")
    with requests.get(MODEL_URL, stream=True, timeout=30) as reply:
        reply.raise_for_status()
        total, done, shown = int(reply.headers.get("content-length", 0)), 0, -1
        with open(part, "wb") as f:
            for chunk in reply.iter_content(1 << 16):
                f.write(chunk)
                done += len(chunk)
                if total and done * 20 // total != shown:
                    shown = done * 20 // total
                    print(f"\rDownloading speech model (first run only): {shown * 5}%", end="", flush=True)
    print(flush=True)
    unpacked = MODEL_HOME / (MODEL_NAME + ".unpacking")
    shutil.rmtree(unpacked, ignore_errors=True)
    with zipfile.ZipFile(part) as z:
        z.extractall(unpacked)
    shutil.rmtree(MODEL_HOME / MODEL_NAME, ignore_errors=True)
    (unpacked / MODEL_NAME).rename(MODEL_HOME / MODEL_NAME)
    shutil.rmtree(unpacked, ignore_errors=True)
    part.unlink()
    return MODEL_HOME / MODEL_NAME


class Listener:
    """Continuously turns microphone audio into ("voice", hearings, time) events.
    `hearings` is the recognizer's best guesses, best first, as (text, score)."""

    def __init__(self, model_dir: Path, events: queue.Queue, device=None):
        import vosk
        vosk.SetLogLevel(-1)
        with quiet_stderr():
            import sounddevice as sd
            info = sd.query_devices(device, "input")
        self.vosk = vosk
        self.rate = int(info["default_samplerate"])
        self.model = vosk.Model(str(model_dir))
        self.known: dict[str, bool] = {}
        self.recognizer = None
        self.events = events
        self.audio: queue.Queue[bytes] = queue.Queue()
        self.muted = threading.Event()
        self.reset = threading.Event()
        self.lock = threading.Lock()
        self.vocabulary: str | None = None  # waiting to be picked up by the recognizer thread
        self.since = time.monotonic()       # results from audio before this time are stale
        self.listen_for(command_phrases())
        threading.Thread(target=self._recognize, daemon=True).start()
        with quiet_stderr():
            self.stream = sd.RawInputStream(samplerate=self.rate, blocksize=self.rate // 10,
                                            device=device, dtype="int16", channels=1,
                                            callback=self._on_audio)
            self.stream.start()

    def listen_for(self, phrases) -> None:
        """Set what the recognizer can hear (it changes every turn)."""
        for word in {w for p in phrases for w in p.split()} - self.known.keys():
            self.known[word] = self.model.vosk_model_find_word(word) >= 0
        cleaned = {" ".join(w for w in p.split() if self.known[w]) for p in phrases} - {""}
        with self.lock:
            self.vocabulary = json.dumps(sorted(cleaned) + ["[unk]"])
        self.reset.set()

    def _on_audio(self, data, frames, time_info, status) -> None:
        if not self.muted.is_set():
            self.audio.put(bytes(data))

    def _recognize(self) -> None:
        while True:
            chunk = self.audio.get()
            if self.reset.is_set():
                self.reset.clear()
                with self.lock:
                    vocabulary, self.vocabulary = self.vocabulary, None
                if vocabulary:
                    self.recognizer = self.vosk.KaldiRecognizer(self.model, self.rate, vocabulary)
                    self.recognizer.SetMaxAlternatives(ALTERNATIVES)
                elif self.recognizer:
                    self.recognizer.Reset()
            if self.recognizer and self.recognizer.AcceptWaveform(chunk):
                result = json.loads(self.recognizer.Result())
                hearings = [(a.get("text", ""), a.get("confidence", 0.0))
                            for a in result.get("alternatives", [result])]
                if hearings and hearings[0][0]:
                    self.events.put(("voice", hearings, time.monotonic()))

    def mute(self) -> None:
        self.muted.set()

    def unmute(self) -> None:
        time.sleep(ECHO_GUARD)          # let the room's echo of our own voice die down
        while not self.audio.empty():
            with contextlib.suppress(queue.Empty):
                self.audio.get_nowait()
        self.reset.set()
        self.since = time.monotonic()
        self.muted.clear()

    def close(self) -> None:
        with contextlib.suppress(Exception):
            self.stream.stop()
            self.stream.close()


# --------------------------------------------------------------------------- engine

def find_stockfish(saved: str | None) -> str | None:
    def usable(p) -> bool:
        p = Path(p)
        if not p.is_file():
            return False
        if os.name == "nt":
            return p.suffix.lower() == ".exe"
        return os.access(p, os.X_OK)

    candidates = [os.environ.get("STOCKFISH_PATH"), saved, shutil.which("stockfish"),
                  "/usr/games/stockfish", "/usr/local/bin/stockfish", "/opt/homebrew/bin/stockfish",
                  "/usr/bin/stockfish", "/snap/bin/stockfish", "/opt/local/bin/stockfish"]
    for c in candidates:
        if c and usable(c):
            return str(c)
    home = Path.home()
    roots = [SCRIPT_DIR, Path.cwd(), home / "Downloads", home / "Desktop", home / "Documents", home]
    if os.name == "nt":
        local = Path(os.environ.get("LOCALAPPDATA", home / "AppData/Local"))
        roots += [Path(os.environ.get("ProgramFiles", r"C:\Program Files")),
                  Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")),
                  Path("C:/"), local / "Programs", local / "Microsoft/WinGet/Packages"]
    for root in roots:
        for pattern in ("[sS]tockfish*", "[sS]tockfish*/[sS]tockfish*", "[sS]tockfish*/*/[sS]tockfish*"):
            with contextlib.suppress(OSError):
                for p in sorted(root.glob(pattern)):
                    if usable(p) and p.suffix.lower() not in (".txt", ".md", ".zip", ".tar", ".nnue"):
                        return str(p)
    return None


def ask_stockfish_path() -> str | None:
    out("I couldn't find Stockfish on this computer.")
    while True:
        try:
            raw = input("Path to your Stockfish executable (Enter to quit): ").strip().strip("\"'")
        except EOFError:
            return None
        if not raw:
            return None
        path = Path(raw).expanduser()
        if path.is_dir():
            inside = [p for p in sorted(path.rglob("[sS]tockfish*")) if p.is_file()
                      and (p.suffix.lower() == ".exe" if os.name == "nt" else os.access(p, os.X_OK))]
            if inside:
                return str(inside[0])
        elif path.is_file():
            return str(path)
        out("Nothing usable there; try again.")


class Opponent:
    def __init__(self, path: str, elo: int, think: float):
        self.engine = chess.engine.SimpleEngine.popen_uci(path)
        options = self.engine.options
        if "UCI_Elo" not in options or "UCI_LimitStrength" not in options:
            self.engine.quit()
            raise RuntimeError("this Stockfish has no UCI_Elo option; install Stockfish 11 or newer")
        self.elo_min = int(options["UCI_Elo"].min)
        self.elo_max = int(options["UCI_Elo"].max)
        self.elo = self.set_elo(elo)
        self.think = think

    def set_elo(self, elo: int) -> int:
        self.elo = max(self.elo_min, min(self.elo_max, int(elo)))
        self.engine.configure({"UCI_LimitStrength": True, "UCI_Elo": self.elo})
        return self.elo

    def choose(self, board: chess.Board, game: object) -> chess.Move:
        return self.engine.play(board, chess.engine.Limit(time=self.think), game=game).move

    def close(self) -> None:
        try:
            self.engine.quit()
        except Exception:
            with contextlib.suppress(Exception):
                self.engine.close()


# --------------------------------------------------------------------------- game

def load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text())
    except (OSError, ValueError):
        return {}


def save_config(config: dict) -> None:
    with contextlib.suppress(OSError):
        # Readable by you only: it may hold your PushWard key.
        fd = os.open(CONFIG_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(config, indent=2))
        os.chmod(CONFIG_PATH, 0o600)


class Coach:
    def __init__(self, opponent: Opponent, speaker: Speaker, config: dict, color: bool):
        self.opponent = opponent
        self.speaker = speaker
        self.config = config
        self.listener: Listener | None = None
        self.island: Island | None = None
        self.user_color = color
        self.board = chess.Board()
        self.game = object()
        self.last_reply: tuple[str, str] | None = None
        self.quit = False
        self._paused = 0
        self._voice_key = None

    # ---- mic / voice
    @contextlib.contextmanager
    def mic_off(self):
        """Mute the mic while the engine thinks and while the computer talks."""
        self._paused += 1
        if self.listener and self._paused == 1:
            self.listener.mute()
        try:
            yield
        finally:
            self._paused -= 1
            if self.listener and self._paused == 0:
                self.sync_voice()
                self.listener.unmute()

    def say(self, text: str) -> None:
        with self.mic_off():
            self.speaker.speak(text)

    def tell(self, printed: str, spoken: str | None, voice: bool) -> None:
        """Feedback: printed always, spoken only when the player was talking."""
        out(printed)
        if voice and spoken:
            self.say(spoken)

    # ---- game flow
    def new_game(self, announce: bool = True, voice: bool = False) -> None:
        self.board.reset()
        self.game = object()
        self.last_reply = None
        if announce:
            side = "white" if self.user_color == chess.WHITE else "black"
            self.tell(f"New game. You're {side}.", f"New game. You play {side}.", voice)
        if self.board.turn != self.user_color:
            self.engine_turn()

    def engine_turn(self) -> None:
        with self.mic_off():
            move = self.opponent.choose(self.board, self.game)
            words, line = move_words(self.board, move), numbered_san(self.board, move)
            self.board.push(move)
            self.last_reply = (line, words)
            out(line)
            message = self.result()
            if message:
                out(message)
            if self.island:  # shown on the phone instead of spoken
                self.show_reply()
            else:
                self.speaker.speak(words)
                if message:
                    self.speaker.speak(message)

    def play(self, move: chess.Move) -> None:
        with self.mic_off():
            line = numbered_san(self.board, move)
            out(line)
            self.board.push(move)
            message = self.result()
            if not message:
                self.engine_turn()
                return
            out(message)
            if self.island:
                self.island.show(message, f"You played {line}", self.result_label(), self.board,
                                 self.user_color, "flag.checkered", urgent=True)
            else:
                self.speaker.speak(message)

    def result(self) -> str | None:
        outcome = self.board.outcome()
        if outcome and outcome.winner is not None:
            return "Checkmate. You win." if outcome.winner == self.user_color else "Checkmate. Stockfish wins."
        if outcome:
            return {chess.Termination.STALEMATE: "Draw by stalemate.",
                    chess.Termination.INSUFFICIENT_MATERIAL: "Draw: insufficient material.",
                    chess.Termination.FIVEFOLD_REPETITION: "Draw by repetition.",
                    chess.Termination.SEVENTYFIVE_MOVES: "Draw by the 75-move rule.",
                    }.get(outcome.termination, "Draw.")
        if self.board.is_repetition(3):
            return "Draw by repetition."
        if self.board.is_fifty_moves():
            return "Draw by the 50-move rule."
        return None

    def show_reply(self, alert: bool = True) -> None:
        """Put Stockfish's latest reply, or the result it led to, on the Dynamic Island."""
        board = self.board
        if not self.island or not board.move_stack or board.turn != self.user_color:
            return
        move = board.pop()
        line, words = numbered_san(board, move), move_words(board, move)
        san, piece = board.san(move), chess.piece_name(board.piece_type_at(move.from_square))
        board.push(move)
        spelled = words[0].upper() + words[1:]
        message = self.result()
        if message:
            self.island.show(message, f"{line} {spelled}", self.result_label(), board, self.user_color,
                             "flag.checkered", urgent=True, alert=alert)
        else:
            self.island.show(line, spelled, compact_san(san), board, self.user_color,
                             f"mdi:chess-{piece}", urgent=board.is_check(), alert=alert)

    def result_label(self) -> str:
        """The result in at most 4 characters, for the Dynamic Island."""
        outcome = self.board.outcome(claim_draw=True)
        if outcome and outcome.winner is not None:
            return "Won" if outcome.winner == self.user_color else "Lost"
        return "Draw"

    def undo(self, voice: bool) -> None:
        own_moves = len(self.board.move_stack) - (0 if self.user_color == chess.WHITE else 1)
        if own_moves <= 0:
            self.tell("Nothing to undo.", "Nothing to undo.", voice)
            return
        popped = 0
        while self.board.move_stack and (popped == 0 or self.board.turn != self.user_color):
            self.board.pop()
            popped += 1
        self.last_reply = None
        if self.island and self.island.live:
            self.show_reply(alert=False)  # quietly put back the reply that's now on the board
        self.tell("Taken back. Your move.", "Taken back.", voice)

    # ---- input
    def handle(self, text: str, voice: bool) -> None:
        words = normalize(text)
        command = parse_command(words)
        if command:
            self.run_command(*command, voice=voice)
            return
        if not words:
            return
        if self.result():
            self.tell("The game is over. Say 'new game' to play again.", "The game is over. Say new game.", voice)
            return
        reading = read_move(self.board, text, typed=not voice)
        moves = reading.moves
        if reading.status == "move":
            self.play(moves[0])
        elif reading.status == "ambiguous" and len({m.from_square for m in moves}) == 1:
            self.tell(f"Promote to what? e.g. 'pawn {chess.square_name(moves[0].to_square)} queen'.",
                      "Promote to which piece?", voice)
        elif reading.status == "ambiguous":
            starts = list(dict.fromkeys(m.from_square for m in moves))
            first = next(m for m in moves if m.from_square == starts[0])
            example = " ".join([chess.piece_name(self.board.piece_type_at(first.from_square)),
                                chess.square_name(first.from_square), chess.square_name(first.to_square)])
            sans = " or ".join(self.board.san(next(m for m in moves if m.from_square == s)) for s in starts)
            self.tell(f"Which one: {sans}? Add the starting square, e.g. '{example}'.",
                      "Which one? From " + " or ".join(say_square(s) for s in starts) + "?", voice)
        elif reading.status == "illegal":
            self.tell(f"Not a legal move: {text}" + (". Please repeat." if voice else ""),
                      f"{text} is not legal. Please repeat.", voice)
        elif reading.status == "need piece":
            self.tell("Say the piece too, e.g. 'pawn e4' or 'knight f3'.", "Say the piece too.", voice)
        elif voice:
            self.tell("Didn't catch that. Please repeat.", "Please repeat the move.", voice)
        else:
            out(f"Didn't understand '{text}'. Type 'help' for examples.")

    def handle_voice(self, hearings: list[tuple[str, float]]) -> None:
        text, score = hearings[0]
        heard = strip_unknown(text.split())
        if not heard or not self.sounds_like_chess(heard):
            return  # background talk or noise: ignore
        command = parse_command(heard)
        # A move may have an unrecognized sound before or after it ("um, knight f3").
        # Commands change the game without a legality check, so they must be heard cleanly.
        if "[unk]" in heard or (command and "[unk]" in text.split()):
            self.tell("Didn't catch that. Please repeat.", "Please repeat.", voice=True)
            return
        if command and command[0] in ("board", "help", "quit"):
            return  # typed only
        # Never guess: if a nearly-as-likely hearing means a different move or command, ask.
        meaning = self.meaning(heard)
        for other, other_score in hearings[1:]:
            if score - other_score > CLOSE_CALL:
                break
            alternative = self.meaning(strip_unknown(other.split()))
            if meaning and alternative and alternative != meaning:
                self.tell(f"Not sure: '{' '.join(heard)}' or '{' '.join(strip_unknown(other.split()))}'? "
                          "Please repeat.", "Please repeat.", voice=True)
                return
        self.handle(" ".join(heard), voice=True)

    def meaning(self, words: list[str]):
        """What a hearing would do: a command, a single legal move, or None."""
        if not words or "[unk]" in words:
            return None
        command = parse_command(words)
        if command:
            return command if command[1] is not None or command[0] not in ("elo", "time") else None
        reading = read_move(self.board, " ".join(words), typed=False)
        return reading.moves[0] if reading.status == "move" else None

    def voice_phrases(self) -> list[str]:
        # Lone piece words let an illegal move be heard as itself ("not legal")
        # instead of being bent into something else.
        phrases = list(command_phrases()) + ["king", "queen", "rook", "bishop", "knight", "pawn",
                                              "takes", "castle"]
        if self.board.turn == self.user_color and not self.result():
            phrases += move_phrases(self.board)
        return phrases

    def sync_voice(self) -> None:
        """Point the recognizer at the moves that are legal in the current position."""
        key = (self.board.fen(), self.user_color)
        if self.listener and key != self._voice_key:
            self._voice_key = key
            self.listener.listen_for(self.voice_phrases())

    @staticmethod
    def sounds_like_chess(heard: list[str]) -> bool:
        command = parse_command(heard)
        if command:
            return command[1] is not None or command[0] not in ("elo", "time")  # "hello" ~ "elo"
        if any(w in PIECES or w in CAPTURE or w in CASTLE or w in NATO for w in heard):
            return True
        return any(a in FILES and b in RANKS for a, b in zip(heard, heard[1:]))

    def run_command(self, name: str, value, voice: bool) -> None:
        if name == "new":
            self.new_game(voice=voice)
        elif name == "color":
            self.user_color = value
            self.config["color"] = "white" if value == chess.WHITE else "black"
            save_config(self.config)
            self.new_game(voice=voice)
        elif name == "elo":
            if value is None or value < 100:
                self.tell("Give the Elo as a number, e.g. 'elo 1500'.", "Please repeat the Elo.", voice)
                return
            elo = self.opponent.set_elo(int(value))
            note = "" if elo == int(value) else f" (Stockfish allows {self.opponent.elo_min}-{self.opponent.elo_max})"
            self.config["elo"] = elo
            save_config(self.config)
            self.tell(f"Elo {elo}{note}", f"Elo {elo}", voice)
        elif name == "time":
            if value is None or value <= 0:
                self.tell("Give the time in seconds, e.g. 'time 1.5'.", "Please repeat the time.", voice)
                return
            self.opponent.think = round(max(0.05, min(60.0, float(value))), 2)
            self.config["think"] = self.opponent.think
            save_config(self.config)
            self.tell(f"Engine time {self.opponent.think:g} s per move",
                      f"{self.opponent.think:g} seconds per move", voice)
        elif name == "undo":
            self.undo(voice)
        elif name == "repeat":
            if self.last_reply:
                out(self.last_reply[0])
                if self.island:
                    self.island.repeat()
                else:
                    self.say(self.last_reply[1])
            else:
                self.tell("No reply to repeat yet.", "Nothing to repeat.", voice)
        elif name == "board":
            out(board_text(self.board, self.user_color))
        elif name == "help":
            out(HELP)
        elif name == "quit":
            self.quit = True


# --------------------------------------------------------------------------- main

def start_listener(args, events: queue.Queue) -> Listener | None:
    """Set up voice input, or explain what's missing and fall back to typing."""
    try:
        import vosk  # noqa: F401
        with quiet_stderr():
            import sounddevice  # noqa: F401
    except ImportError:
        out("Voice input needs:  pip install vosk sounddevice   (typing works meanwhile)")
        return None
    except OSError:
        out("Voice input needs PortAudio:  sudo apt install libportaudio2   (typing works meanwhile)")
        return None
    try:
        model_dir = find_model(args.model)
    except Exception as error:
        out(f"Couldn't get the speech model ({error}). Download {MODEL_URL}, unzip it next to "
            f"this script (or run with --model FOLDER). Typing works meanwhile.")
        return None
    try:
        device = int(args.mic) if args.mic and args.mic.isdigit() else args.mic
        return Listener(model_dir, events, device)
    except Exception as error:
        out(f"Microphone unavailable ({error}). Try --list-mics and --mic. Typing works meanwhile.")
        return None


def read_keyboard(events: queue.Queue) -> None:
    while True:
        try:
            line = input()
        except (EOFError, OSError):
            events.put(("eof",))
            return
        events.put(("typed", line))


def main() -> None:
    config = load_config()
    parser = argparse.ArgumentParser(description="Play your local Stockfish by voice.")
    parser.add_argument("--stockfish", help="path to the Stockfish executable (remembered)")
    parser.add_argument("--elo", type=int, default=config.get("elo", DEFAULT_ELO),
                        help=f"opponent strength (default {DEFAULT_ELO})")
    parser.add_argument("--time", type=float, default=config.get("think", DEFAULT_THINK),
                        help=f"engine thinking time in seconds per move (default {DEFAULT_THINK})")
    parser.add_argument("--color", choices=["white", "black"], default=config.get("color", "white"))
    parser.add_argument("--model", help=f"folder of the Vosk model (default: {MODEL_NAME}, downloaded once)")
    parser.add_argument("--mic", help="microphone number or name (see --list-mics)")
    parser.add_argument("--list-mics", action="store_true", help="list microphones and exit")
    parser.add_argument("--no-mic", action="store_true", help="type moves only")
    parser.add_argument("--no-voice", action="store_true", help="don't speak at all")
    parser.add_argument("--island", action="store_true",
                        help="show Stockfish's replies on your iPhone's Dynamic Island instead of "
                             "speaking them (needs the PushWard app; remembered)")
    parser.add_argument("--no-island", action="store_true", help="speak replies again (remembered)")
    parser.add_argument("--island-sound", choices=ISLAND_SOUNDS, default=config.get("island_sound", "default"),
                        help="alert sound that pops the Dynamic Island open; 'none' updates it quietly")
    args = parser.parse_args()

    if args.list_mics:
        with quiet_stderr():
            import sounddevice as sd
            devices = sd.query_devices()
        mics = [f"{i}: {d['name']}" for i, d in enumerate(devices) if d["max_input_channels"] > 0]
        out("\n".join(mics) if mics else "No microphones found.")
        return

    path = args.stockfish or find_stockfish(config.get("stockfish"))
    opponent = None
    for _ in range(3):
        if not path:
            path = ask_stockfish_path()
            if not path:
                sys.exit("Stockfish is needed. Install it, or run with --stockfish PATH.")
        try:
            opponent = Opponent(path, args.elo, max(0.05, args.time))
            break
        except Exception as error:  # not an engine, wrong architecture, too old...
            out(f"Couldn't start Stockfish at {path}: {error}")
            path = None
    if opponent is None:
        sys.exit(1)
    if config.get("stockfish") != path:
        config["stockfish"] = path
        save_config(config)

    island = False if args.no_island else True if args.island else config.get("island", False)
    if (island, args.island_sound) != (config.get("island", False), config.get("island_sound", "default")):
        config.update(island=island, island_sound=args.island_sound)
        save_config(config)

    events: queue.Queue = queue.Queue()
    coach = Coach(opponent, Speaker(enabled=not args.no_voice), config,
                  chess.WHITE if args.color == "white" else chess.BLACK)
    if config.get("island"):
        coach.island = start_island(args, config)
    if not args.no_mic:
        coach.listener = start_listener(args, events)
    threading.Thread(target=read_keyboard, args=(events,), daemon=True).start()

    side = "white" if coach.user_color == chess.WHITE else "black"
    how = "Say or type" if coach.listener else "Type"
    where = " Replies go to your Dynamic Island." if coach.island else ""
    out(f"You're {side} vs Stockfish (Elo {opponent.elo}, {opponent.think:g} s/move).{where} "
        f"{how} your moves; type 'help' for commands.")
    try:
        coach.new_game(announce=False)
        coach.sync_voice()
        while not coach.quit:
            try:
                event = events.get(timeout=0.25)
            except queue.Empty:
                continue
            if event[0] == "typed":
                coach.handle(event[1], voice=False)
            elif event[0] == "voice":
                if coach.listener and event[2] >= coach.listener.since:
                    coach.handle_voice(event[1])
            elif event[0] == "eof" and not coach.listener:
                break
            coach.sync_voice()
    except KeyboardInterrupt:
        out()
    finally:
        if coach.listener:
            coach.listener.close()
        if coach.island:
            coach.island.close()
        opponent.close()


if __name__ == "__main__":
    main()
