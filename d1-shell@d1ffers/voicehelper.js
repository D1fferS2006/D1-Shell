/* D1-Shell voice typing — the link to the Python helper (voice/d1voice.py).
 *
 * Deliberately imports nothing from resource:///org/gnome/shell/, so it runs
 * under plain gjs and is tested against the REAL helper (tests/voice/
 * test_voicehelper.js). Everything is async: a blocking read here would
 * freeze the whole desktop.
 *
 * Protocol (JSON lines, see d1voice.py): we send start / stop; the helper sends
 * ready, loading, model, listening, partial, type, stopped, error, idle-exit.
 * This file adds two of its own for the UI: {ev: 'crashed', gaveUp} and a
 * synthetic {ev: 'stopped', reason: 'crash'} when a session dies mid-way.
 *
 * Restart rules (agreed 2026-11-02, can change):
 *  - after `idle-exit` the helper is restarted AT ONCE (fresh = ~16 MB) and
 *    this is not a crash;
 *  - any other exit is a crash: nothing restarts until the next start(); after
 *    3 crashes inside 60 s, start() refuses (gaveUp) until the window passes.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const HOME = GLib.get_home_dir();
export const DEFAULT_PYTHON = `${HOME}/Apps/d1-voice/venv/bin/python`;
export const DEFAULT_SCRIPT = `${HOME}/D1fferS/D1-Shell/voice/d1voice.py`;
export const CRASH_LIMIT = 3;
export const CRASH_WINDOW_US = 60 * 1000 * 1000;

const ACTIVE = new Set(['starting', 'loading', 'listening']);

export class VoiceHelper {
    constructor({python = DEFAULT_PYTHON, script = DEFAULT_SCRIPT, extraArgs = [],
        onEvent = () => {}, log = m => console.log(m)} = {}) {
        this._argv = [python, script, ...extraArgs];
        this._onEvent = onEvent;
        this._log = log;
        this._proc = null;
        this._state = 'off';        // off | idle | starting | loading | listening | stopping
        this._crashes = [];
        this._writeQueue = [];
        this._writing = false;
        this._destroyed = false;
        this._idleExit = false;
        this.spawnCount = 0;
    }

    get state() { return this._state; }
    get active() { return ACTIVE.has(this._state); }
    get pid() { return this._proc?.get_identifier() ?? null; }

    get gaveUp() {
        const now = GLib.get_monotonic_time();
        this._crashes = this._crashes.filter(t => now - t < CRASH_WINDOW_US);
        return this._crashes.length >= CRASH_LIMIT;
    }

    /* Start the helper process if it isn't running. Returns false on failure. */
    spawn() {
        if (this._proc || this._destroyed)
            return !!this._proc;
        for (const f of this._argv.slice(0, 2)) {
            if (!GLib.file_test(f, GLib.FileTest.EXISTS)) {
                this._log(`D1-Shell voice: missing ${f}`);
                return false;
            }
        }
        let proc;
        try {
            proc = Gio.Subprocess.new(this._argv,
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        } catch (e) {
            this._log(`D1-Shell voice: could not start helper — ${e}`);
            return false;
        }
        this._proc = proc;
        this.spawnCount++;
        this._idleExit = false;
        this._state = 'idle';
        this._writeQueue = [];
        this._writing = false;
        this._stdin = proc.get_stdin_pipe();
        this._cancel = new Gio.Cancellable();
        const stdout = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe(),
            close_base_stream: true});
        this._readLine(proc, stdout, this._cancel);
        proc.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (e) {
                this._log(`D1-Shell voice: wait failed — ${e}`);
            }
            this._onExit(p);
        });
        return true;
    }

    _readLine(proc, stdout, cancel) {
        stdout.read_line_async(GLib.PRIORITY_DEFAULT, cancel, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    this._log(`D1-Shell voice: read failed — ${e}`);
                return;
            }
            if (line === null)
                return;                     // EOF; _onExit handles the rest
            if (this._destroyed || proc !== this._proc)
                return;
            let ev = null;
            try {
                ev = JSON.parse(line);
            } catch (e) {
                this._log(`D1-Shell voice: bad line from helper: ${line.slice(0, 80)}`);
            }
            if (ev)
                this._handle(ev);
            this._readLine(proc, stdout, cancel);
        });
    }

    _handle(ev) {
        switch (ev.ev) {
        case 'loading': this._state = 'loading'; break;
        case 'listening': this._state = 'listening'; break;
        case 'stopped': this._state = 'idle'; break;
        case 'idle-exit': this._idleExit = true; break;
        }
        this._emit(ev);
    }

    _emit(ev) {
        if (this._destroyed)
            return;
        try {
            this._onEvent(ev);
        } catch (e) {
            this._log(`D1-Shell voice: event handler failed on ${ev.ev} — ${e}`);
        }
    }

    _onExit(proc) {
        if (proc !== this._proc)
            return;
        const wasActive = this.active || this._state === 'stopping';
        this._proc = null;
        this._stdin = null;
        this._cancel?.cancel();
        this._cancel = null;
        this._state = 'off';
        if (this._destroyed)
            return;
        if (this._idleExit) {
            this._idleExit = false;
            this.spawn();                   // fresh and small again, not a crash
            return;
        }
        this._crashes.push(GLib.get_monotonic_time());
        const status = proc.get_if_exited() ? `exit ${proc.get_exit_status()}`
            : `signal ${proc.get_term_sig?.() ?? '?'}`;
        this._log(`D1-Shell voice: helper died (${status})`);
        if (wasActive)
            this._emit({ev: 'stopped', reason: 'crash'});
        this._emit({ev: 'crashed', gaveUp: this.gaveUp});
    }

    _send(cmd) {
        if (!this._stdin)
            return;
        this._writeQueue.push(new TextEncoder().encode(`${JSON.stringify({cmd})}\n`));
        this._flush();
    }

    /* GIO allows one pending write per stream, so writes are chained. */
    _flush() {
        if (this._writing || !this._writeQueue.length || !this._stdin)
            return;
        this._writing = true;
        const stdin = this._stdin;
        stdin.write_bytes_async(new GLib.Bytes(this._writeQueue.shift()), GLib.PRIORITY_DEFAULT, null,
            (s, res) => {
                try {
                    s.write_bytes_finish(res);
                } catch (e) {
                    this._log(`D1-Shell voice: write failed — ${e}`);
                }
                this._writing = false;
                if (stdin === this._stdin)
                    this._flush();
            });
    }

    /* Returns false if the helper can't be started (missing, or gave up). */
    start() {
        if (this._destroyed || this.active)
            return this.active;
        if (!this._proc && this.gaveUp)
            return false;
        if (!this.spawn())
            return false;
        this._state = 'starting';
        this._send('start');
        return true;
    }

    stop() {
        if (!this._proc || !this.active)
            return;
        this._state = 'stopping';
        this._send('stop');
    }

    toggle() {
        if (this.active) {
            this.stop();
            return true;
        }
        return this.start();
    }

    /* For tests: kill the helper as if it crashed. */
    _kill() {
        this._proc?.force_exit();
    }

    destroy() {
        this._destroyed = true;
        this._cancel?.cancel();
        const proc = this._proc;
        this._proc = null;
        this._state = 'off';
        if (proc) {
            /* End of stdin makes the helper quit by itself; SIGTERM makes sure. */
            try {
                this._stdin?.close(null);
            } catch (e) {}
            proc.send_signal(15);
        }
        this._stdin = null;
    }
}
