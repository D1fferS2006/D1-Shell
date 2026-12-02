#!/usr/bin/env python3
"""Voice typing test for D1-Shell (step 3, 2026-11-02).

  record   You read 10 sentences + talk freely once; each clip is saved as a WAV.
  analyse  Streams every clip through Medium and Small at real speaking speed and
           reports mistakes (word error rate), delays, RAM and CPU.

Run with the d1-voice venv:
  ~/Apps/d1-voice/venv/bin/python voicetest.py record
  ~/Apps/d1-voice/venv/bin/python voicetest.py analyse
"""
import argparse, json, os, re, resource, subprocess, sys, time, wave
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice"))
from shaper import Shaper

OUT = Path(os.environ.get("D1VOICE_OUT", Path.home() / "Apps/d1-voice/test-recordings"))
CHUNK_S = 0.1          # audio fed to the model in 100 ms pieces, paced like a live mic
TAIL_SILENCE_S = 2.0   # silence after each clip, so the model can notice the pause

SENTENCES = [
    "Can you send me the notes from yesterday's meeting before lunch?",
    "I think we should move the deadline to the end of next week.",
    "The weather in London has been grey and rainy all month.",
    "Please remind me to buy milk, bread and some coffee on the way home.",
    "I'm working on a custom GNOME extension written in JavaScript.",
    "The Python helper talks to the shell through standard input and output.",
    "My business management lecture starts early tomorrow morning.",
    "Honestly, I wasn't expecting the results to be this good.",
    "Let's open the terminal, check the logs and restart the service.",
    "Could you explain how compound interest works in a simple way?",
]
PUNCT = [  # (read aloud exactly, expected typed text)
    ("Buy milk comma bread and some coffee full stop", "Buy milk, bread and some coffee."),
    ("Are you coming tonight question mark", "Are you coming tonight?"),
    ("Dear Sam comma new line thanks for the notes full stop", "Dear Sam,\nThanks for the notes."),
    ("I finished the report full stop it is on the shared drive full stop",
     "I finished the report. It is on the shared drive."),
    ("Wow comma that was fast exclamation mark", "Wow, that was fast!"),
    ("First point full stop new paragraph second point full stop", "First point.\n\nSecond point."),
]
FREE = "FREE TALK: say anything you like for about 20 to 30 seconds."


# ---------------------------------------------------------------- record
def record(punct=False):
    import numpy as np
    import sounddevice as sd

    OUT.mkdir(parents=True, exist_ok=True)
    sr = int(sd.query_devices(kind="input")["default_samplerate"])
    prompts = [p for p, _ in PUNCT] if punct else SENTENCES + [FREE]
    print(f"\nRecording to {OUT}  ({sr} Hz)\n"
          "For each line: press Enter, read it in your normal voice, press Enter again.\n"
          "Type r then Enter to redo the last clip, q then Enter to quit.\n")
    i = 0
    while i < len(prompts):
        print(f"[{i + 1}/{len(prompts)}]  {prompts[i]}")
        cmd = input("   Enter = start ").strip().lower()
        if cmd == "q":
            break
        if cmd == "r" and i > 0:
            i -= 1
            continue
        frames = []
        with sd.InputStream(samplerate=sr, channels=1, dtype="float32",
                            callback=lambda d, n, t, s: frames.append(d.copy())):
            input("   ● recording... Enter = stop ")
        audio = np.concatenate(frames)[:, 0] if frames else np.zeros(0, "float32")
        peak = float(np.abs(audio).max()) if audio.size else 0.0
        path = OUT / f"clip{i + 1:02d}.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
            w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
        warn = "  ⚠ very quiet, check the mic" if peak < 0.05 else ""
        print(f"   saved {path.name}  {audio.size / sr:.1f} s  peak {peak:.2f}{warn}\n")
        i += 1
    (OUT / "prompts.json").write_text(json.dumps(prompts, indent=1))
    print("Done. Tell Claude the recording is finished.")


# ---------------------------------------------------------------- analyse
def words(text):
    text = text.lower().replace("’", "'")
    return re.findall(r"[a-z0-9']+", text)


def wer(ref, hyp):
    r, h = words(ref), words(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return d[len(h)], len(r)


def load(path):
    import numpy as np
    with wave.open(str(path)) as w:
        sr = w.getframerate()
        a = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype("float32") / 32768
    return a, sr


def run_model(arch_name):
    """Child process: one model, all clips, prints one JSON line."""
    import numpy as np
    import moonshine_voice as m
    from moonshine_voice.download import get_model_for_language
    from moonshine_voice.transcriber import LineCompleted, LineTextChanged

    arch = getattr(m.ModelArch, arch_name)
    t0 = time.monotonic()
    path, arch = get_model_for_language("en", arch, on_progress=lambda f, n: None)
    tr = m.Transcriber(path, arch)
    load_s = time.monotonic() - t0

    results, cpu_used, wall_used = [], 0.0, 0.0
    for clip in sorted(OUT.glob("clip*.wav")):
        audio, sr = load(clip)
        audio = np.concatenate([audio, np.zeros(int(TAIL_SILENCE_S * sr), "float32")])
        stream = tr.create_stream()
        events = {"done": [], "first_text": {}}
        start_wall = [0.0]

        def on(ev):
            now = time.monotonic() - start_wall[0]
            ln = ev.line
            if isinstance(ev, LineTextChanged) and ln.line_id not in events["first_text"]:
                events["first_text"][ln.line_id] = now - ln.start_time
            if isinstance(ev, LineCompleted):
                events["done"].append({"text": ln.text, "end": ln.start_time + ln.duration,
                                       "lag": now - (ln.start_time + ln.duration),
                                       "on_pause": True})
        stream.add_listener(on)
        step = int(CHUNK_S * sr)
        c0 = os.times()
        stream.start()
        start_wall[0] = time.monotonic()
        behind = 0.0
        for k in range(0, len(audio), step):
            due = start_wall[0] + k / sr
            late = time.monotonic() - due
            if late < 0:
                time.sleep(-late)
            else:
                behind = max(behind, late)
            stream.add_audio(audio[k:k + step].tolist(), sr)
        n_on_pause = len(events["done"])
        stream.stop()
        for d in events["done"][n_on_pause:]:
            d["on_pause"] = False  # only completed when the stream was stopped
        c1 = os.times()
        cpu_used += (c1.user - c0.user) + (c1.system - c0.system)
        wall_used += c1.elapsed - c0.elapsed
        results.append({"clip": clip.name,
                        "text": " ".join(d["text"].strip() for d in events["done"]),
                        "lines": events["done"],
                        "first_text": list(events["first_text"].values()),
                        "max_behind": behind,
                        "audio_s": len(audio) / sr - TAIL_SILENCE_S})
    print(json.dumps({"model": arch_name, "load_s": load_s, "clips": results,
                      "avg_cores": cpu_used / wall_used if wall_used else 0,
                      "peak_ram_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024}))


def analyse(punct=False):
    prompts = json.loads((OUT / "prompts.json").read_text())
    expected = dict(PUNCT) if punct else {}
    for arch in os.environ.get("D1VOICE_MODELS", "MEDIUM_STREAMING,SMALL_STREAMING").split(","):
        out = subprocess.run([sys.executable, __file__, "_run", arch],
                             capture_output=True, text=True, env={**os.environ, "D1VOICE_OUT": str(OUT)})
        lines = [l for l in out.stdout.splitlines() if l.startswith("{")]
        if not lines:
            print(f"{arch} failed:\n{out.stderr[-2000:]}")
            continue
        r = json.loads(lines[-1])
        print(f"\n===== {arch}   load {r['load_s']:.1f} s   peak RAM {r['peak_ram_mb']:.0f} MB"
              f"   avg CPU {r['avg_cores']:.1f} cores")
        errs = total = 0
        lags, firsts, missed = [], [], 0
        for c in r["clips"]:
            idx = int(c["clip"][4:6]) - 1
            ref = prompts[idx] if idx < len(prompts) else ""
            free = ref.startswith("FREE")
            if not free:
                e, n = wer(ref, c["text"]); errs += e; total += n
            for ln in c["lines"]:
                if ln["on_pause"]:
                    lags.append(ln["lag"])
                else:
                    missed += 1
            firsts += c["first_text"]
            tag = "free" if free else f"{e}/{n} wrong"
            print(f"  {c['clip']} ({c['audio_s']:.1f} s, {tag}, fell behind max {c['max_behind']:.2f} s)")
            if not free:
                print(f"     said: {ref}")
            print(f"     got : {c['text']}")
            sh = Shaper()
            typed = "".join(sh.feed(l["text"]) for l in c["lines"]) + sh.finish()
            print(f"     typed: {typed!r}")
            if ref in expected:
                ok = typed == expected[ref]
                print("     " + ("MATCH" if ok else f"want : {expected[ref]!r}"))
        if total:
            print(f"  WORD ERROR RATE: {errs}/{total} = {100 * errs / total:.1f}%")
        if lags:
            lags.sort()
            print(f"  pause -> phrase finished: median {lags[len(lags) // 2]:.2f} s, worst {lags[-1]:.2f} s"
                  f"  ({len(lags)} phrases; {missed} only finished at stop)")
        if firsts:
            firsts.sort()
            print(f"  start talking -> first words shown: median {firsts[len(firsts) // 2]:.2f} s,"
                  f" worst {firsts[-1]:.2f} s")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "_run":
        run_model(sys.argv[2]); sys.exit()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("mode", choices=["record", "analyse"])
    p.add_argument("--set", choices=["main", "punct"], default="main",
                   help="punct = the spoken-punctuation clips (saved in test-recordings/punct)")
    a = p.parse_args()
    if a.set == "punct":
        OUT = OUT / "punct"
    {"record": record, "analyse": analyse}[a.mode](a.set == "punct")
