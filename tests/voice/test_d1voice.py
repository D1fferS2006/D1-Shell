#!/usr/bin/env python3
"""Tests for voice/d1voice.py, driven exactly like the extension will drive it
(JSON lines on stdin/stdout), with the user's recordings in place of the mic.
Run: python3 test_d1voice.py   (needs ~/Apps/d1-voice and the test recordings)"""
import json, queue, subprocess, sys, threading, time, wave
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "voice" / "d1voice.py"
PY = Path.home() / "Apps/d1-voice/venv/bin/python"
REC = Path.home() / "Apps/d1-voice/test-recordings"
results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"\n     {detail}"))


def wav_len(p):
    with wave.open(str(p)) as w:
        return w.getnframes() / w.getframerate()


class H:
    def __init__(self, *args):
        self.p = subprocess.Popen([str(PY), str(HELPER), *args], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.q = queue.Queue()
        self.err = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: self.err.extend(self.p.stderr), daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            self.q.put((time.monotonic(), json.loads(line)))

    def send(self, cmd):
        self.p.stdin.write(json.dumps({"cmd": cmd}) + "\n")
        self.p.stdin.flush()

    def until(self, ev, timeout, **match):
        """Collect events until one named ev (with matching fields) arrives."""
        got, end = [], time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                t, e = self.q.get(timeout=end - time.monotonic())
            except queue.Empty:
                break
            got.append(e)
            if e["ev"] == ev and all(e.get(k) == v for k, v in match.items()):
                return got, t
        return got, None

    def rss_mb(self):
        for line in open(f"/proc/{self.p.pid}/status"):
            if line.startswith("VmRSS"):
                return int(line.split()[1]) / 1024

    def close(self):
        try:
            self.p.stdin.close()
        except Exception:
            pass
        try:
            self.p.wait(5)
        except subprocess.TimeoutExpired:
            self.p.kill()


def typed(events):
    return "".join(e["text"] for e in events if e["ev"] == "type")


def session(h, clip, extra=1.5):
    h.send("start")
    time.sleep(wav_len(clip) + extra)
    t_stop = time.monotonic()
    h.send("stop")
    evs, t = h.until("stopped", 15)
    return evs, (t - t_stop if t else None)


# 1-4: a spoken-punctuation clip, twice in one helper
clip = REC / "punct/clip04.wav"
h = H("--wav", str(clip))
evs, _ = h.until("ready", 10)
check("ready on start", evs and evs[-1]["ev"] == "ready", evs)
idle_rss = h.rss_mb()

h.send("start")
first, _ = h.until("listening", 10)
names = [e["ev"] for e in first]
check("first start: loading -> model loaded -> listening",
      names == ["loading", "model", "listening"], names)
time.sleep(wav_len(clip) + 1.5)
busy_rss = h.rss_mb()
t_stop = time.monotonic()
h.send("stop")
evs, t = h.until("stopped", 15, reason="key")
want = "I finished the report. It is on the shared drive."
check("typed text matches", typed(evs) == want, f"got {typed(evs)!r}")
check("partial (bubble) events were sent", any(e["ev"] == "partial" and e["text"] for e in evs))
check("stop -> stopped in under 1.5 s", t is not None and t - t_stop < 1.5, t and t - t_stop)
check("bubble cleared at the end", [e for e in evs if e["ev"] == "partial"][-1]["text"] == "")

evs, lag = session(h, clip)
names = [e["ev"] for e in evs]
check("second start reuses the model (no loading)", "loading" not in names and "listening" in names, names)
check("second session types the same", typed(evs) == want, typed(evs))
h.send("stop")
evs, _ = h.until("stopped", 5)
check("stop while idle just answers stopped", evs and evs[-1] == {"ev": "stopped", "reason": "key"}, evs)
h.send("bogus")
h.p.stdin.write("not json\n"); h.p.stdin.flush()
t0 = time.monotonic()
h.close()
check("end of stdin -> helper exits cleanly", h.p.returncode == 0, (h.p.returncode, h.err[-3:]))
check("unknown/bad commands logged, not fatal", any("unknown command" in l for l in h.err)
      and any("bad command" in l for l in h.err), h.err[-3:])
print(f"     RSS: ready {idle_rss:.0f} MB, listening {busy_rss:.0f} MB")

# 5: auto-stop on silence, no stop sent
clip = REC / "clip04.wav"
h = H("--wav", str(clip), "--silence-stop", "2", "--idle-unload", "2")
h.until("ready", 10)
h.send("start")
evs, t = h.until("stopped", wav_len(clip) + 10)
check("auto-stop on silence", evs and evs[-1] == {"ev": "stopped", "reason": "silence"}, evs[-2:])
check("auto-stop still types everything",
      typed(evs) == "Please remind me to buy milk bread and some coffee on the way home.", typed(evs))

# 6: idle exit (model dropped, helper exits 0, a fresh one starts small)
h.send("start"); h.until("listening", 5); h.send("stop"); h.until("stopped", 10)
evs, t = h.until("idle-exit", 5)
check("idle -> model unloaded then idle-exit", t is not None
      and [e["ev"] for e in evs][-2:] == ["model", "idle-exit"], evs)
try:
    h.p.wait(5)
except subprocess.TimeoutExpired:
    pass
check("idle-exit ends the process with code 0", h.p.returncode == 0, h.p.returncode)
h.close()
t0 = time.monotonic()
h = H("--wav", str(clip))
evs, t = h.until("ready", 10)
check("a fresh helper is ready quickly (< 2 s)", t is not None and t - t0 < 2, t and t - t0)
print(f"     fresh helper ready in {t - t0:.2f} s, RSS {h.rss_mb():.0f} MB")
h.send("start")
evs, _ = h.until("listening", 10)
check("fresh helper loads the model on start", [e["ev"] for e in evs] == ["loading", "model", "listening"], evs)
h.send("stop"); h.until("stopped", 10)
h.close()

# 7: broken audio source -> error, helper survives
h = H("--wav", "/nonexistent.wav")
h.until("ready", 10)
h.send("start")
evs, t = h.until("stopped", 10)
check("bad source -> error + stopped(error)",
      any(e["ev"] == "error" for e in evs) and evs[-1] == {"ev": "stopped", "reason": "error"}, evs)
h.send("stop")
evs, _ = h.until("stopped", 5)
check("helper still answers after an error", bool(evs), evs)
h.close()

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
