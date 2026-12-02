"""Turn Moonshine's finished phrases into the text that gets typed.

Fix A (join): the model ends every phrase at a pause with . or ?, even mid-sentence
("buy milk. Bread and..."). The last mark of each phrase is HELD; if another phrase
follows it is dropped and the next phrase continues the sentence (first word
lower-cased). The held mark is typed only at stop.

Fix B (spoken punctuation): "full stop", "comma", "question mark", "exclamation mark",
"new line", "new paragraph" become the marks themselves, typed at once.

No Backspace is ever needed: nothing already typed is changed. Pure Python, no
imports from Moonshine, so it is testable on its own. Choices here can change.
"""
import re

SPOKEN = [  # longest first, matched on whole words, case-insensitive
    (("new", "paragraph"), "\n\n"),
    (("new", "line"), "\n"),
    (("full", "stop"), "."),
    (("period",), "."),
    (("question", "mark"), "?"),
    (("exclamation", "mark"), "!"),
    (("exclamation", "point"), "!"),
    (("comma",), ","),
]
ENDS_SENTENCE = {".", "?", "!", "\n", "\n\n"}
KEEP_CASE = {"i", "i'm", "i'll", "i've", "i'd"}
TOKEN = re.compile(r"\S+")
EDGE_PUNCT = ".,?!;:"
SPOKEN_HYPHEN = re.compile(
    r"-(?=(full|new|question|exclamation|comma|period)\b)", re.IGNORECASE)


def _bare(word):
    return word.strip(EDGE_PUNCT + "\"'").lower()


def _lower_first(word):
    core = word.lstrip("\"'(")
    if _bare(word) in KEEP_CASE:
        return word
    letters = [c for c in core if c.isalpha()]
    if len(letters) > 1 and all(c.isupper() for c in letters):
        return word          # GNOME, NASA
    if any(c.isupper() for c in core[1:]):
        return word          # JavaScript, McDonald
    return word[: len(word) - len(core)] + core[:1].lower() + core[1:]


def _cap_first(word):
    core = word.lstrip("\"'(")
    pre = word[: len(word) - len(core)]
    return pre + core[:1].upper() + core[1:]


class Shaper:
    def __init__(self):
        self.held = ""          # phrase-end mark waiting for stop
        self.cap_next = True    # next word starts a sentence
        self.at_start = True    # nothing typed yet in this session
        self.after_newline = False

    def _items(self, text):
        """Split a phrase into ('word', w) and ('mark', m) items."""
        # the model sometimes glues a spoken mark on with a hyphen: "drive-full stop"
        text = SPOKEN_HYPHEN.sub(" ", text)
        words = TOKEN.findall(text)
        out, i = [], 0
        while i < len(words):
            for pattern, mark in SPOKEN:
                n = len(pattern)
                if tuple(_bare(w) for w in words[i:i + n]) == pattern:
                    # the model often wraps a spoken mark in its own punctuation:
                    # "milk, comma, bread" -> drop the comma it put on "milk"
                    if out and out[-1][0] == "word":
                        out[-1] = ("word", out[-1][1].rstrip(EDGE_PUNCT))
                    out.append(("mark", mark))
                    i += n
                    break
            else:
                out.append(("word", words[i]))
                i += 1
        return out

    def feed(self, phrase):
        """A finished phrase arrived; return the text to type now."""
        items = self._items(phrase.strip())
        if not items:
            return ""
        # A: hold the model's own phrase-end punctuation until we know what follows
        held = ""
        if items[-1][0] == "word":
            w = items[-1][1]
            stripped = w.rstrip(EDGE_PUNCT)
            if stripped and stripped != w:
                held = w[len(stripped):]
                items[-1] = ("word", stripped)
        out = []
        # what to do with the PREVIOUS phrase's held punctuation:
        # words follow -> keep a comma/;/: ("Wow," is right), drop . ? ! (fix A)
        # a spoken mark follows -> drop it all (the spoken one wins)
        if self.held and items[0][0] == "word":
            out.append("".join(c for c in self.held if c in ",;:")[:1])
        first = True
        for kind, val in items:
            if kind == "mark":
                out.append(val)
                self.after_newline = val.startswith("\n")
                self.cap_next = val in ENDS_SENTENCE
                self.held = ""
            else:
                if first and not self.cap_next:
                    val = _lower_first(val)
                elif self.cap_next:
                    val = _cap_first(val)
                need_space = not self.at_start and not self.after_newline
                out.append((" " if need_space else "") + val)
                self.cap_next = False
                self.after_newline = False
                self.at_start = False
            first = False
        # explicit marks count as typed text too
        if out:
            self.at_start = False
        self.held = held        # a newer phrase always replaces the old held mark
        if held:
            self.cap_next = False   # the sentence carries on unless stop comes
        return "".join(out)

    def finish(self):
        """Stop was pressed; return the held . ? ! (if any) to type last.
        A held comma is dropped: stopping ends the text."""
        held, self.held = self.held, ""
        return next((c for c in reversed(held) if c in ".?!"), "")
