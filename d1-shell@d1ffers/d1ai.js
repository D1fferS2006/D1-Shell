/* D1-AI client — feature #5.
 *
 * HTTP client for D1-AI's harness. **This file deliberately imports nothing
 * from resource:///org/gnome/shell/**, so it runs under plain `gjs` against the
 * real service without a desktop anywhere near it. That is the same split that
 * proved keepawake.js before its widget existed, and here it matters more: the
 * one failure mode that freezes the whole desktop — mouse included — is a
 * blocking HTTP call, and this is the file that could contain one.
 *
 * Every call below is async. There is no send_and_read(), no read_bytes(), no
 * spin loop. If you are editing this file, that is the invariant to preserve.
 *
 * It talks to the HARNESS on :8088, never to llama-server on :8080. Pointing a
 * widget at the model directly bypasses the conversation, the token budget and
 * the tools — that mistake is what created the web page this feature replaces.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

export const DEFAULT_BASE = 'http://127.0.0.1:8088';

/* Read in 8 KiB bites. SSE frames are small; this only bounds one read. */
const CHUNK = 8192;

/* Frames are separated by a blank line, and each carries an `event:` name and a
 * `data:` JSON payload — confirmed against d1ai/service.py, not assumed. */
const RE_EVENT = /^event: (\w+)$/m;
const RE_DATA = /^data: (.*)$/m;

export class D1AIError extends Error {
    constructor(message, {status = 0, offline = false} = {}) {
        super(message);
        this.name = 'D1AIError';
        this.status = status;
        /* The widget shows "service not running" for this rather than an error,
         * because a stopped daemon is a normal state, not a fault. */
        this.offline = offline;
    }
}

export class D1AIClient {
    constructor(base = DEFAULT_BASE) {
        this._base = base.replace(/\/+$/, '');
        this._session = new Soup.Session();
        this._encoder = new TextEncoder();
        this._decoder = new TextDecoder();
        this._chat = null;      /* {cancellable, stream} while a reply streams */
    }

    get base() {
        return this._base;
    }

    /* --- one-shot JSON ---------------------------------------------------
     *
     * Resolves to the parsed body. Rejects with a D1AIError; `offline` is set
     * when nothing is listening, which the caller treats as a state rather
     * than a failure.
     */
    _json(method, path, body = null) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new(method, `${this._base}${path}`);
            if (!msg) {
                reject(new D1AIError(`bad URL: ${this._base}${path}`));
                return;
            }

            if (body !== null) {
                const bytes = new GLib.Bytes(this._encoder.encode(JSON.stringify(body)));
                msg.set_request_body_from_bytes('application/json', bytes);
            }

            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (session, res) => {
                let payload;
                try {
                    payload = session.send_and_read_finish(res);
                } catch (e) {
                    /* Connection refused / no route: the daemon is not up. */
                    reject(new D1AIError(`${method} ${path}: ${e.message}`, {offline: true}));
                    return;
                }

                const status = msg.get_status();
                if (status < 200 || status >= 300) {
                    reject(new D1AIError(`${method} ${path}: HTTP ${status}`, {status}));
                    return;
                }

                const text = this._decoder.decode(payload.get_data() ?? new Uint8Array());
                try {
                    resolve(text.length > 0 ? JSON.parse(text) : {});
                } catch (e) {
                    reject(new D1AIError(`${method} ${path}: bad JSON — ${e.message}`, {status}));
                }
            });
        });
    }

    state() {
        return this._json('GET', '/api/state');
    }

    /* {turns, state, slash} — note `slash` is SERVED, never hardcoded here. A
     * second view writing out its own copy of the command list is exactly how
     * D1-AI ended up with two disagreeing token counters. */
    conversation() {
        return this._json('GET', '/api/conversation');
    }

    clear() {
        return this._json('POST', '/api/clear', {});
    }

    start(model = null) {
        return this._json('POST', '/api/start', model ? {model} : {});
    }

    stop() {
        return this._json('POST', '/api/stop', {});
    }

    /* --- streaming chat --------------------------------------------------
     *
     * Opens POST /api/chat and feeds frames to the handlers as they arrive:
     *
     *   onDelta({text})                    a token (or several)
     *   onStep({tool, argument, result})   a tool ran — a tool turn does NOT
     *                                      stream, so these ARE the progress
     *   onReply({text, tok_s, generated})  the WHOLE answer, and the only text
     *                                      a tool turn ever sends. Missing this
     *                                      is why a /read answer rendered as
     *                                      nothing until the view was reopened.
     *   onStatus({message})                "starting the model…", "read tools —
     *                                      this one does not stream", etc.
     *   onError({message})                 the service reported a failure
     *   onDone({state})                    finished; carries fresh state
     *
     * All six are what service.py emits — checked by grepping every _event()
     * call, after a first pass read only two of them and dropped the rest.
     *
     * Returns a cancel function. Calling it aborts the request and no further
     * handler fires.
     */
    chat(text, handlers = {}) {
        const {onDelta, onStep, onReply, onStatus, onError, onDone} = handlers;
        const cancellable = new Gio.Cancellable();
        let finished = false;

        /* `kind` is passed explicitly rather than comparing fn to onDone/onError:
         * when a caller omits both handlers they are both `undefined`, and an
         * undefined `fn` would then compare equal to onDone and end the stream
         * on the first frame that had no handler. */
        const finish = (kind, fn, arg) => {
            if (finished || cancellable.is_cancelled())
                return;
            if (kind === 'done' || kind === 'error')
                finished = true;
            try {
                fn?.(arg);
            } catch (e) {
                /* A throwing handler must not kill the read loop. */
                console.warn(`D1-AI client: ${kind} handler threw — ${e}`);
            }
        };

        const msg = Soup.Message.new('POST', `${this._base}/api/chat`);
        if (!msg) {
            finish('error', onError, {message: 'bad URL'});
            return () => {};
        }
        /* The field is `text` — read out of service.py's _chat(), after `message`
         * was guessed and earned a 400. */
        const payload = new GLib.Bytes(this._encoder.encode(JSON.stringify({text})));
        msg.set_request_body_from_bytes('application/json', payload);

        this._session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
            let stream;
            try {
                stream = session.send_finish(res);
            } catch (e) {
                if (!cancellable.is_cancelled())
                    finish('error', onError, {message: `chat: ${e.message}`});
                return;
            }

            const status = msg.get_status();
            if (status < 200 || status >= 300) {
                finish('error', onError, {message: `chat: HTTP ${status}`});
                stream.close_async(GLib.PRIORITY_DEFAULT, null, () => {});
                return;
            }

            this._chat = {cancellable, stream};
            /* Bytes, not a string. GJS's TextDecoder has no `{stream: true}`
             * option (proven — it throws), so we cannot decode chunk by chunk
             * and keep a partial character across the boundary. Instead we
             * buffer raw bytes, cut on the frame separator, and decode whole
             * frames. That is safe for multi-byte UTF-8 too: every continuation
             * byte is >= 0x80, so a literal \n can never appear inside one.
             *
             * Note D1-AI's web app.js DOES use {stream: true} — correct in a
             * browser, unavailable here. The page's SSE code does not port. */
            let buffer = new Uint8Array(0);

            /* One async read, re-armed from its own callback. This is the loop,
             * and it never blocks: control returns to the main loop between
             * every chunk. */
            const pump = () => {
                stream.read_bytes_async(CHUNK, GLib.PRIORITY_DEFAULT, cancellable, (src, r) => {
                    let bytes;
                    try {
                        bytes = src.read_bytes_finish(r);
                    } catch (e) {
                        if (!cancellable.is_cancelled())
                            finish('error', onError, {message: `chat stream: ${e.message}`});
                        this._closeChat(stream);
                        return;
                    }

                    if (cancellable.is_cancelled()) {
                        this._closeChat(stream);
                        return;
                    }

                    const size = bytes.get_size();
                    if (size === 0) {
                        /* Server closed. `done` should already have fired; if it
                         * didn't, say so rather than hanging a spinner forever. */
                        if (!finished)
                            finish('error', onError, {message: 'chat stream ended early'});
                        this._closeChat(stream);
                        return;
                    }

                    const chunk = bytes.get_data();
                    const grown = new Uint8Array(buffer.length + chunk.length);
                    grown.set(buffer, 0);
                    grown.set(chunk, buffer.length);
                    buffer = grown;

                    const {frames, rest} = D1AIClient.cutFrames(buffer);
                    buffer = rest;

                    for (const raw of frames) {
                        const parsed = D1AIClient.parseFrame(this._decoder.decode(raw));
                        if (!parsed)
                            continue;
                        const {name, data} = parsed;
                        if (name === 'delta')
                            finish('delta', onDelta, data);
                        else if (name === 'step')
                            finish('step', onStep, data);
                        else if (name === 'reply')
                            finish('reply', onReply, data);
                        else if (name === 'status')
                            finish('status', onStatus, data);
                        else if (name === 'error')
                            finish('error', onError, data);
                        else if (name === 'done')
                            finish('done', onDone, data);
                    }

                    if (finished) {
                        this._closeChat(stream);
                        return;
                    }
                    pump();
                });
            };
            pump();
        });

        return () => this.abort();
    }

    /* Cut a byte buffer at every "\n\n", returning the complete frames and the
     * unterminated tail. Static and pure, so it is testable without a network:
     * the chunk boundary is exactly where a stream parser goes wrong, and the
     * only way to test that is to feed it split buffers on purpose. */
    static cutFrames(buffer) {
        const frames = [];
        let start = 0;
        for (let i = 0; i + 1 < buffer.length; i++) {
            if (buffer[i] === 0x0a && buffer[i + 1] === 0x0a) {
                frames.push(buffer.subarray(start, i));
                start = i + 2;
                i++;                /* don't re-read the second newline */
            }
        }
        return {frames, rest: buffer.subarray(start)};
    }

    /* Split out and static so the frame parser is testable on its own — it is
     * the one piece of real parsing in this file. */
    static parseFrame(frame) {
        const text = frame.trim();
        if (text.length === 0)
            return null;
        const name = RE_EVENT.exec(text)?.[1];
        if (!name)
            return null;
        const raw = RE_DATA.exec(text)?.[1] ?? '{}';
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            data = {};
        }
        return {name, data};
    }

    /* True while a reply is streaming. */
    get streaming() {
        return this._chat !== null;
    }

    abort() {
        const chat = this._chat;
        this._chat = null;
        if (!chat)
            return;
        chat.cancellable.cancel();
        chat.stream.close_async(GLib.PRIORITY_DEFAULT, null, () => {});
    }

    _closeChat(stream) {
        this._chat = null;
        stream.close_async(GLib.PRIORITY_DEFAULT, null, () => {});
    }

    destroy() {
        this.abort();
        this._session.abort();
    }
}
