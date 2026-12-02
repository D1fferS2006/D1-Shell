#!/usr/bin/env python3
"""D1-Shell voice typing helper (design agreed 2026-11-02, can change).

Started by the D1-Shell extension, talks JSON lines:
  stdin  (extension -> helper): {"cmd": "start"} | {"cmd": "stop"} | {"cmd": "quit"}
                                 end of stdin = quit (the helper dies with the shell)
  stdout (helper -> extension): {"ev": "ready"}
                                 {"ev": "loading"}            model loading, grey dot
                                 {"ev": "listening"}          red dot
                                 {"ev": "partial", "text": s} live bubble text ("" = clear)
                                 {"ev": "type", "text": s}    type this into the focused window
                                 {"ev": "stopped", "reason": "key"|"silence"|"error"}
                                 {"ev": "model", "loaded": bool}
                                 {"ev": "idle-exit"}          about to exit on purpose: the model went
                                                              unused for --idle-unload s. Exit code 0;
                                                              the extension restarts the helper at once
                                                              (fresh = ~16 MB vs ~170 MB after an unload)
                                 {"ev": "error", "msg": s}

Nothing is written to disk: no audio, no text. Errors go to stderr (the journal).
Run with ~/Apps/d1-voice/venv/bin/python. For tests, --wav FILE replaces the mic.
"""
import argparse, json, queue, sys, threading, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from shaper import Shaper

CHUNK_S = 0.1


def log(msg):
    print(f"d1voice: {msg}", file=sys.stderr, flush=True)


class Out:
    """Thread-safe JSON-lines writer."""
    def __init__(self):
        self.lock = threading.Lock()

    def __call__(self, ev, **kw):
        with self.lock:
            sys.stdout.write(json.dumps({"ev": ev, **kw}) + "\n")
            sys.stdout.flush()


# ------------------------------------------------------------ audio sources
class MicSource:
    def __init__(self, audio_q):
        import sounddevice as sd
        self.sr = int(sd.query_devices(kind="input")["default_samplerate"])
        self.stream = sd.InputStream(
            samplerate=self.sr, channels=1, dtype="float32",
            blocksize=int(self.sr * CHUNK_S),
            callback=lambda d, n, t, s: audio_q.put(d[:, 0].copy()))
        self.stream.start()

    def close(self):
        self.stream.stop()
        self.stream.close()


class WavSource:
    """Test stand-in for the mic: plays a WAV at real speed, then silence."""
    def __init__(self, audio_q, path, speed=1.0):
        import wave
        import numpy as np
        with wave.open(str(path)) as w:
            self.sr = w.getframerate()
            data = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype("float32") / 32768
        self.alive = True
        step = int(self.sr * CHUNK_S)

        def run():
            t0, k = time.monotonic(), 0
            while self.alive:
                chunk = data[k:k + step] if k < len(data) else np.zeros(step, "float32")
                audio_q.put(chunk)
                k += step
                delay = t0 + k / self.sr / speed - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
        threading.Thread(target=run, daemon=True).start()

    def close(self):
        self.alive = False


# ------------------------------------------------------------ helper
class Helper:
    def __init__(self, args):
        self.args = args
        self.out = Out()
        self.cmd_q = queue.Queue()
        self.audio_q = queue.Queue()
        self.transcriber = None
        self.last_used = time.monotonic()
        self.source = None
        self.stream = None
        self.shaper = None
        self.last_speech = 0.0

    # --- model
    def load_model(self):
        if self.transcriber is not None:
            return
        self.out("loading")
        import moonshine_voice as m
        from moonshine_voice.download import get_model_for_language
        path, arch = get_model_for_language(
            "en", getattr(m.ModelArch, self.args.model), on_progress=lambda f, n: None)
        self.transcriber = m.Transcriber(path, arch)
        self.out("model", loaded=True)

    def unload_model(self):
        if self.transcriber is not None:
            self.transcriber.close()
            self.transcriber = None
            self.out("model", loaded=False)

    # --- session
    def start(self):
        if self.source is not None:
            return
        while not self.audio_q.empty():
            self.audio_q.get_nowait()
        # the mic opens FIRST, so nothing said during the model load is lost
        self.source = (WavSource(self.audio_q, self.args.wav, self.args.speed)
                       if self.args.wav else MicSource(self.audio_q))
        self.load_model()
        from moonshine_voice.transcriber import LineCompleted, LineTextChanged, LineStarted
        self.shaper = Shaper()
        self.stream = self.transcriber.create_stream()

        def on_event(ev):
            if isinstance(ev, (LineStarted, LineTextChanged)):
                self.last_speech = time.monotonic()
                self.out("partial", text=ev.line.text.strip())
            elif isinstance(ev, LineCompleted):
                self.last_speech = time.monotonic()
                text = self.shaper.feed(ev.line.text)
                self.out("partial", text="")
                if text:
                    self.out("type", text=text)
        self.stream.add_listener(on_event)
        self.stream.start()
        self.last_speech = time.monotonic()
        self.out("listening")

    def feed_pending(self):
        fed = False
        while True:
            try:
                chunk = self.audio_q.get_nowait()
            except queue.Empty:
                return fed
            self.stream.add_audio(chunk.tolist(), self.source.sr)
            fed = True

    def stop(self, reason):
        """End a session. Every step is guarded, so a failure half-way through a
        start or a stop still closes the mic and still answers "stopped"."""
        if self.source is None and self.stream is None:
            self.out("stopped", reason=reason)
            return
        if self.source is not None:
            try:
                self.source.close()
            except Exception as e:
                log(f"closing the audio source: {e!r}")
        if self.stream is not None:
            try:
                self.feed_pending()          # audio already captured still counts
                self.stream.stop()           # flushes the last phrase via the listener
                tail = self.shaper.finish()
                if tail:
                    self.out("type", text=tail)
            except Exception as e:
                log(f"finishing the stream: {e!r}")
                self.out("error", msg=str(e))
            try:
                self.stream.close()
            except Exception:
                pass
        self.source = self.stream = self.shaper = None
        self.last_used = time.monotonic()
        self.out("partial", text="")
        self.out("stopped", reason=reason)

    # --- main loop
    def read_stdin(self):
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                self.cmd_q.put(json.loads(line).get("cmd", ""))
            except ValueError:
                log(f"bad command line: {line[:80]!r}")
        self.cmd_q.put("quit")           # EOF: the extension (or shell) is gone

    def run(self):
        threading.Thread(target=self.read_stdin, daemon=True).start()
        self.out("ready")
        while True:
            try:
                cmd = self.cmd_q.get(timeout=0.05 if self.source else 1.0)
            except queue.Empty:
                cmd = None
            try:
                if cmd == "start":
                    self.start()
                elif cmd == "stop":
                    self.stop("key")
                elif cmd == "quit":
                    if self.source is not None:
                        self.stop("key")
                    return
                elif cmd:
                    log(f"unknown command {cmd!r}")
                if self.source is not None and self.stream is not None:
                    self.feed_pending()
                    if time.monotonic() - self.last_speech > self.args.silence_stop:
                        self.stop("silence")
                elif (self.transcriber is not None
                      and time.monotonic() - self.last_used > self.args.idle_unload):
                    # dropping the model alone leaves ~170 MB of libraries loaded;
                    # exiting and being restarted fresh gets back to ~16 MB
                    self.unload_model()
                    self.out("idle-exit")
                    return
            except Exception as e:
                log(f"error: {e!r}")
                self.out("error", msg=str(e))
                if self.source is not None or self.stream is not None or cmd == "start":
                    self.stop("error")


def main():
    p = argparse.ArgumentParser(description="D1-Shell voice typing helper")
    p.add_argument("--model", default="SMALL_STREAMING")
    p.add_argument("--silence-stop", type=float, default=60.0, help="auto-stop after N s with no speech")
    p.add_argument("--idle-unload", type=float, default=600.0,
                   help="after N s unused: drop the model and exit (idle-exit)")
    p.add_argument("--wav", help="TEST ONLY: read this WAV instead of the mic")
    p.add_argument("--speed", type=float, default=1.0, help="TEST ONLY: WAV playback speed")
    Helper(p.parse_args()).run()


if __name__ == "__main__":
    main()
