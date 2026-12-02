#!/usr/bin/env python3
"""Tests for voice/shaper.py (fix A join + fix B spoken punctuation).
Run: python3 test_shaper.py"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice"))
from shaper import Shaper

CASES = [
    # (phrases as the model finished them, expected typed text)
    (["Please remind me to buy milk.", "Bread and some coffee on the way home."],
     "Please remind me to buy milk bread and some coffee on the way home."),
    (["Can you send me the notes?"], "Can you send me the notes?"),
    (["Buy milk, comma, bread and coffee, full stop."], "Buy milk, bread and coffee."),
    (["Buy milk comma", "Bread and coffee full stop"], "Buy milk, bread and coffee."),
    (["Are you coming tonight question mark"], "Are you coming tonight?"),
    (["I finished the report. Full stop.", "It is on the drive full stop"],
     "I finished the report. It is on the drive."),
    (["Dear Sam, comma.", "New line.", "Thanks for the notes."], "Dear Sam,\nThanks for the notes."),
    (["Wow comma that was fast exclamation mark"], "Wow, that was fast!"),
    (["I think.", "I'm right."], "I think I'm right."),
    (["I am working on.", "GNOME and.", "JavaScript today."], "I am working on GNOME and JavaScript today."),
    (["Hello full stop", "how are you question mark"], "Hello. How are you?"),
    (["New paragraph", "Next point."], "\n\nNext point."),
    (["Full stop."], "."),
    (["Wow,", "That was fast exclamation mark."], "Wow, that was fast!"),
    (["Dear son, comma.", "New line thank you for the notes full stop"], "Dear son,\nThank you for the notes."),
    (["Dear son,", "Comma. New line thank you full stop"], "Dear son,\nThank you."),
    (["It is on the shared drive-full stop."], "It is on the shared drive."),
    (["Wow,"], "Wow"),
    (["Done?."], "Done."),
    ([], ""),
]

fails = 0
for phrases, want in CASES:
    s = Shaper()
    got = "".join(s.feed(p) for p in phrases) + s.finish()
    ok = got == want
    fails += not ok
    print(("PASS " if ok else "FAIL ") + repr(got) + ("" if ok else f"\n     want {want!r}"))
print(f"\n{len(CASES) - fails}/{len(CASES)} passed")
sys.exit(1 if fails else 0)
