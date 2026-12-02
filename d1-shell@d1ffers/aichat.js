/* D1-AI window — feature #5, the widget half.
 *
 * A panel button whose dropdown is a chat with the local model. This file owns the UI only; every byte of HTTP lives in d1ai.js,
 * which has no shell imports and was proven under plain gjs before any of this.
 *
 * SHAPE — settled by the user over two rounds of rendered mock-ups and one
 * round of real use, 2026-09-22:
 *   - A PANEL DROPDOWN under the top-right button, made large. A centred
 *     ModalDialog was built and tried; the user preferred the dropdown back
 *     under its button. The cost of that choice is that GNOME owns Esc — it
 *     closes the menu — which is why stopping a reply is a BUTTON, not a key.
 *   - The "transcript" layout (design 2 of five): no bubbles. Each turn is a
 *     full-width band with a small coloured label, questions tinted so they act
 *     as dividers. Answers here carry code often, and full width is what code
 *     needs.
 *   - Closing does NOT cancel a running reply. The generation continues on the
 *     server either way, so we keep reading it and the finished answer lands in
 *     the shared conversation. Stop cancels; closing does not.
 *
 * FREEZE SAFETY — the rule this file is written to:
 *   - No timers. Nothing polls. State is fetched when the dialog opens and
 *     while a reply streams, both driven by callbacks.
 *   - Rendering is capped: MAX_TURNS bands, MAX_CHARS per band.
 *   - Every callback body is wrapped — an unhandled throw inside a signal
 *     handler is one of the few things that CAN take the shell down.
 *   - Model output is set as PLAIN TEXT, never Pango markup, so a stray '<' or
 *     '&' in an answer cannot produce a markup parse error.
 *   - An actor disposed by a re-render is never written to again; see alive().
 *
 * LOCK SCREEN — metadata.json carries session-modes ["user","unlock-dialog"]
 * because Keep Awake must survive a lock. That means this button would survive
 * it too, and a chat log readable from the lock screen is a privacy hole. The
 * button hides and the menu closes whenever the session leaves user mode.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {D1AIClient} from './d1ai.js';

const MAX_TURNS = 40;
/* Track width, in px. Must match .d1ai-bar in stylesheet.css. */
const BAR_W = 90;
const MAX_CHARS = 4000;

const ICON = 'chat-message-new-symbolic';   /* verified on disk — chat-symbolic does NOT exist here */

/* An actor can be disposed by a re-render while an async callback still holds
 * it. Touching one then is not catchable as a normal error — GJS logs
 * "has been already disposed" and the call does nothing. */
function alive(actor) {
    return !!actor && !actor.is_finalized?.();
}

function guard(what, fn) {
    try {
        return fn();
    } catch (e) {
        console.warn(`D1-AI window: ${what} — ${e}`);
        return null;
    }
}

function vbox(styleClass, props = {}) {
    return new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: styleClass,
        ...props,
    });
}

function hbox(styleClass, props = {}) {
    return new St.BoxLayout({
        orientation: Clutter.Orientation.HORIZONTAL,
        style_class: styleClass,
        ...props,
    });
}

function chip(text) {
    return new St.Label({
        text, style_class: 'd1ai-chip', y_align: Clutter.ActorAlign.CENTER,
    });
}

/* Split on ``` fences: even chunks prose, odd chunks code. That is the whole of
 * our "markdown support" and it is deliberate — St has no markdown renderer,
 * and parsing more would mean markup, which means escaping model output. */
function splitFences(text) {
    return String(text ?? '').split('```')
        .map((body, i) => ({code: i % 2 === 1, body}));
}

/* ========================================================================== */
/* The panel button and its dropdown                                          */
/* ========================================================================== */

export const D1AIIndicator = GObject.registerClass(
class D1AIIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'D1-AI', false);

        this._extension = extension;
        this.add_child(new St.Icon({
            icon_name: ICON,
            style_class: 'system-status-icon d1ai-icon',
        }));

        this._client = new D1AIClient();
        this._cancelChat = null;
        this._answerLabel = null;
        this._answerText = '';
        this._slash = [];
        this._dead = false;

        this._build();

        this._openId = this.menu.connect('open-state-changed', (_m, open) =>
            guard('open-state-changed', () => open ? this._onOpened() : this._onClosed()));

        /* Hide on the lock screen. Written name-independently on purpose: the
         * shell's JS is not readable on this machine, so rather than trust one
         * property name we try isLocked and fall back to the mode string. */
        this._sessionId = Main.sessionMode.connect('updated', () =>
            guard('sessionMode updated', () => this._syncLock()));
        this._syncLock();
    }

    get isOpen() {
        return this.menu?.isOpen === true;
    }

    toggle() {
        this.menu?.toggle();
    }

    open() {
        this.menu?.open();
    }

    close() {
        this.menu?.close();
    }

    _syncLock() {
        const mode = Main.sessionMode;
        const locked = mode?.isLocked ?? ['unlock-dialog', 'lock-screen'].includes(mode?.currentMode);
        if (locked) {
            this.close();
            this.hide();
        } else {
            this.show();
        }
    }

    /* ---------------------------------------------------------------- UI --- */

    _build() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false, can_focus: false, style_class: 'd1ai-item',
        });
        this.menu.addMenuItem(item);
        const root = vbox('d1ai-root', {x_expand: true});
        item.add_child(root);

        /* --- header: identity left, numbers right ------------------------ */
        const head = hbox('d1ai-hd');
        this._led = new St.Widget({style_class: 'd1ai-led', y_align: Clutter.ActorAlign.CENTER});
        this._title = new St.Label({text: 'D1-AI', style_class: 'd1ai-title',
            y_align: Clutter.ActorAlign.CENTER});

        this._tokens = chip('');
        /* THIRD attempt at this bar, so the reasoning is worth writing down.
         * v1 put the fill in a BinLayout with no alignment: BinLayout children
         * default to FILL, so it stretched to the whole track and read 100% at
         * every occupancy. v2 added x_align: START and the fill got the right
         * WIDTH but rendered CENTRED anyway. v3 stops fighting BinLayout: a
         * horizontal BoxLayout packs from the left by definition, and a spacer
         * with x_expand takes the slack. The width is set with set_width() on
         * the actor rather than CSS, so no style rule can override it. */
        this._barFill = new St.Widget({style_class: 'd1ai-bar-fill', x_expand: false});
        this._barTrack = hbox('d1ai-bar', {y_align: Clutter.ActorAlign.CENTER});
        this._barTrack.add_child(this._barFill);
        this._barTrack.add_child(new St.Widget({x_expand: true}));
        this._speed = chip('');

        this._clearBtn = new St.Button({label: 'Clear', style_class: 'd1ai-clear',
            can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._clearArmed = false;
        this._clearBtn.connect('clicked', () => guard('clear', () => this._onClear()));

        head.add_child(this._led);
        head.add_child(this._title);
        head.add_child(new St.Widget({x_expand: true}));
        head.add_child(this._tokens);
        head.add_child(this._barTrack);
        head.add_child(this._speed);
        head.add_child(this._clearBtn);
        root.add_child(head);

        /* --- the transcript ---------------------------------------------- */
        this._conv = vbox('d1ai-conv', {x_expand: true});
        this._scroll = new St.ScrollView({style_class: 'd1ai-scroll',
            x_expand: true, y_expand: true});
        this._scroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        /* add_actor() is GONE in this GNOME — checked against St-18, not recalled. */
        this._scroll.set_child(this._conv);
        root.add_child(this._scroll);

        /* --- the served / command list ----------------------------------- */
        this._slashBox = vbox('d1ai-slash');
        this._slashBox.hide();
        root.add_child(this._slashBox);

        /* --- footer ------------------------------------------------------ */
        const foot = hbox('d1ai-foot');
        this._entry = new St.Entry({
            hint_text: 'Message…', can_focus: true, x_expand: true,
            style_class: 'd1ai-entry',
        });
        this._entry.clutter_text.connect('activate', () => guard('activate', () => this._send()));
        this._entry.clutter_text.connect('text-changed', () =>
            guard('text-changed', () => this._syncSlash()));

        /* Hidden until a message is sent — the user asked for exactly that. */
        this._stopBtn = new St.Button({label: 'Stop', style_class: 'd1ai-stop',
            can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._stopBtn.connect('clicked', () => guard('stop', () => this._stopChat()));
        this._stopBtn.hide();

        this._sendBtn = new St.Button({label: 'Send', style_class: 'd1ai-send',
            can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._sendBtn.connect('clicked', () => guard('send', () => this._send()));

        foot.add_child(this._entry);
        foot.add_child(this._stopBtn);
        foot.add_child(this._sendBtn);
        root.add_child(foot);

        this.setInitialKeyFocus?.(this._entry);
    }

    /* ------------------------------------------------------------- open --- */

    _onOpened() {
        this._refresh();
        this._entry.grab_key_focus();
    }

    _onClosed() {
        /* Disarm Clear so a half-confirmed delete cannot sit waiting for a stray
         * click next time. A running reply is deliberately NOT cancelled: it
         * should finish so the conversation is stored either way. */
        this._disarmClear();
    }

    /* ------------------------------------------------------------ state --- */

    async _refresh() {
        let conv;
        try {
            conv = await this._client.conversation();
        } catch (e) {
            if (!this._dead)
                this._renderOffline(e);
            return;
        }
        if (this._dead)
            return;
        this._slash = Array.isArray(conv.slash) ? conv.slash : [];
        const state = conv.state ?? {};
        this._renderState(state);
        if (state.running === true)
            this._renderTurns(conv.turns ?? []);
        else
            this._renderStopped();
    }

    _renderState(state) {
        const running = state.running === true;
        this._led.style_class = running ? 'd1ai-led d1ai-led-on' : 'd1ai-led d1ai-led-off';
        this._title.text = running ? (state.label ?? 'D1-AI') : 'No model loaded';

        const ctx = state.context ?? {};
        if (running && typeof ctx.used === 'number' && typeof ctx.n_ctx === 'number') {
            const frac = Math.max(0, Math.min(1, ctx.fraction ?? ctx.used / ctx.n_ctx));
            /* The percentage is in the TEXT as well as the bar on purpose: the
             * bar took three attempts to render correctly, and the number is
             * the part that actually has to be right. */
            this._tokens.text =
                `${ctx.used.toLocaleString()} / ${ctx.n_ctx.toLocaleString()}  ·  ${Math.round(frac * 100)}%`;
            this._barFill.set_width(Math.max(2, Math.round(frac * BAR_W)));
            this._barFill.style_class = frac > 0.85 ? 'd1ai-bar-fill d1ai-bar-hot'
                : frac > 0.6 ? 'd1ai-bar-fill d1ai-bar-warm' : 'd1ai-bar-fill';
            this._barTrack.show();
        } else if (running) {
            /* Model up, conversation empty. service.py returns context: null
             * here, and calling that "nothing loaded" would wrongly imply no
             * model — the distinction matters, so it gets its own wording. */
            this._tokens.text = 'context empty';
            this._barFill.set_width(0);
            this._barTrack.hide();
        } else {
            /* Honesty rule, inherited from D1-AI: a stopped model shows no
             * occupancy rather than the last number it happened to have. */
            this._tokens.text = 'nothing loaded';
            this._barFill.set_width(0);
            this._barTrack.hide();
        }

        /* No speed verdict for a generation too short to mean anything — the
         * service decides that; we do not invent one. */
        const sp = state.speed ?? {};
        const haveSpeed = running && !!sp.verdict && typeof sp.tok_s === 'number';
        this._speed.text = haveSpeed ? `${sp.tok_s.toFixed(1)} tok/s` : '';
        this._speed.visible = haveSpeed;

        this._entry.reactive = running;
        this._sendBtn.reactive = running;
        this._entry.hint_text = running ? 'Message…' : 'Start the model to chat';
    }

    _renderOffline(err) {
        this._answerLabel = null;
        this._conv.destroy_all_children();
        this._led.style_class = 'd1ai-led d1ai-led-off';
        this._title.text = 'D1-AI not reachable';
        this._tokens.text = 'nothing loaded';
        this._speed.text = '';
        this._speed.hide();
        this._barTrack.hide();
        this._entry.reactive = false;
        this._sendBtn.reactive = false;

        const box = vbox('d1ai-empty');
        box.add_child(new St.Label({
            text: err?.offline ? 'The D1-AI service is not running.'
                : `Could not reach D1-AI: ${err?.message ?? err}`,
            style_class: 'd1ai-empty-big'}));
        box.add_child(new St.Label({text: 'Start it from a terminal:   d1 ai start',
            style_class: 'd1ai-empty-hint'}));
        this._conv.add_child(box);
    }

    _renderStopped() {
        this._answerLabel = null;
        this._conv.destroy_all_children();
        const box = vbox('d1ai-empty');
        box.add_child(new St.Label({text: 'The model is stopped',
            style_class: 'd1ai-empty-big'}));
        box.add_child(new St.Label({
            text: 'Starting takes about 7 seconds and claims 2.4 GB of the card.',
            style_class: 'd1ai-empty-hint'}));

        const start = new St.Button({label: 'Start the model', style_class: 'd1ai-start',
            can_focus: true, x_align: Clutter.ActorAlign.CENTER});
        start.connect('clicked', () => guard('start', () => {
            start.reactive = false;
            start.label = 'Starting…';
            this._client.start()
                .then(() => guard('post-start', () => this._refresh()))
                .catch(e => guard('start-failed', () => {
                    if (this._dead || !alive(start))
                        return;
                    start.reactive = true;
                    start.label = 'Start the model';
                    this._addTool(`could not start: ${e.message ?? e}`);
                }));
        }));
        box.add_child(start);
        this._conv.add_child(box);
    }

    _renderTurns(turns) {
        this._answerLabel = null;
        this._conv.destroy_all_children();

        if (turns.length === 0) {
            const box = vbox('d1ai-empty');
            box.add_child(new St.Label({text: 'Ask anything', style_class: 'd1ai-empty-big'}));
            const names = this._slash.map(c => c.name).join('   ');
            if (names)
                box.add_child(new St.Label({text: names, style_class: 'd1ai-empty-hint'}));
            this._conv.add_child(box);
            return;
        }

        for (const turn of turns.slice(-MAX_TURNS)) {
            if (turn.role === 'tool')
                this._addTool(turn.text ?? '');
            else
                this._addTurn(turn.role, turn.text ?? '');
        }
        this._scrollToEnd();
    }

    /* --- transcript bands -------------------------------------------------
     *
     * Design 2: full-width bands, a small uppercase label, and the question
     * tinted so a long thread stays scannable. No bubbles — width is what a
     * code answer needs, and this view will carry a lot of them.
     */
    _addTurn(role, text) {
        const isUser = role === 'user';
        const capped = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…` : text;

        const band = vbox(isUser ? 'd1ai-turn d1ai-q' : 'd1ai-turn d1ai-a', {x_expand: true});
        band.add_child(new St.Label({
            text: isUser ? 'You' : 'D1-AI',
            style_class: isUser ? 'd1ai-lbl d1ai-lbl-q' : 'd1ai-lbl d1ai-lbl-a',
        }));

        const body = vbox('d1ai-body', {x_expand: true});
        this._fill(body, capped);
        band.add_child(body);
        this._conv.add_child(band);
        return body;
    }

    _addTool(text) {
        const capped = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…` : text;
        const band = vbox('d1ai-turn d1ai-steps', {x_expand: true});
        const line = new St.Label({text: `✓ ${capped}`, style_class: 'd1ai-step', x_expand: true});
        line.clutter_text.line_wrap = true;
        line.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        band.add_child(line);
        this._conv.add_child(band);
        return band;
    }

    /* Plain text only — never markup. */
    _fill(body, text) {
        if (!alive(body))
            return;
        body.destroy_all_children();
        for (const {code, body: chunk} of splitFences(text)) {
            if (chunk.length === 0)
                continue;
            const label = new St.Label({
                text: code ? chunk.replace(/^\w*\n/, '').replace(/\n$/, '') : chunk,
                style_class: code ? 'd1ai-code' : 'd1ai-text',
                /* Without x_expand a St.Label takes its NATURAL width — the
                 * width of the text — so wrapping never kicks in and the
                 * paragraph sits in a narrow column. This is why the text did
                 * not fill the window. */
                x_expand: true,
            });
            label.clutter_text.line_wrap = true;
            label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            /* St.Label ellipsizes by default, which silently defeats line_wrap. */
            label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            label.clutter_text.selectable = true;
            body.add_child(label);
        }
    }

    _scrollToEnd() {
        const adj = this._scroll?.vadjustment;
        if (adj)
            adj.value = Math.max(0, adj.upper - adj.page_size);
    }

    /* ------------------------------------------------------------ input --- */

    _syncSlash() {
        const text = this._entry.get_text() ?? '';
        if (!text.startsWith('/') || this._slash.length === 0) {
            this._slashBox.hide();
            return;
        }
        const typed = text.split(/\s/)[0].toLowerCase();
        /* The list is whatever /api/conversation served. It is NOT written out
         * here — a second view keeping its own copy of the commands is how
         * D1-AI ended up with two token counters that disagreed. */
        const hits = this._slash.filter(c => c.name.toLowerCase().startsWith(typed));
        this._slashBox.destroy_all_children();
        if (hits.length === 0) {
            this._slashBox.hide();
            return;
        }
        for (const cmd of hits) {
            const row = hbox('d1ai-cmd');
            row.add_child(new St.Label({text: cmd.name, style_class: 'd1ai-cmd-name'}));
            row.add_child(new St.Label({text: cmd.help ?? '', style_class: 'd1ai-cmd-help'}));
            this._slashBox.add_child(row);
        }
        this._slashBox.show();
    }

    _send() {
        const text = (this._entry.get_text() ?? '').trim();
        if (text.length === 0 || this._cancelChat)
            return;                 /* one generation at a time; the service
                                     * would refuse a second anyway */
        this._entry.set_text('');
        this._slashBox.hide();

        this._addTurn('user', text);
        this._answerText = '';
        this._answerLabel = this._addTurn('assistant', '');
        this._scrollToEnd();
        this._speed.text = 'thinking…';
        this._speed.show();
        this._stopBtn.show();       /* only ever visible while a reply is running */

        this._cancelChat = this._client.chat(text, {
            onDelta: d => guard('onDelta', () => {
                if (this._dead || !alive(this._answerLabel))
                    return;
                this._answerText += d.text ?? '';
                this._fill(this._answerLabel, this._answerText);
                this._scrollToEnd();
            }),
            onStep: s => guard('onStep', () => {
                if (this._dead || !alive(this._answerLabel))
                    return;
                /* A tool turn cannot stream, so these ARE the progress. They go
                 * ABOVE the answer, inserted in place.
                 *
                 * Deliberately not remove_child()+add_child() to reorder: in
                 * Clutter the parent owns the child's reference, so unparenting
                 * the answer band can finalize it while this._answerLabel still
                 * points at it — a crash, not an exception. */
                const answerBand = this._answerLabel.get_parent();
                const band = vbox('d1ai-turn d1ai-steps', {x_expand: true});
                const line = new St.Label({
                    text: `✓ ${s.tool ?? ''} · ${s.argument ?? ''} — ${s.result ?? ''}`,
                    style_class: 'd1ai-step', x_expand: true});
                line.clutter_text.line_wrap = true;
                line.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                band.add_child(line);
                if (answerBand && answerBand.get_parent() === this._conv)
                    this._conv.insert_child_below(band, answerBand);
                else
                    this._conv.add_child(band);
                this._scrollToEnd();
            }),
            /* THE WHOLE ANSWER, and the only text a tool turn ever sends —
             * /read and /code do not stream, so without this the band stayed
             * empty and the answer only appeared after closing and reopening,
             * which re-fetched it from the server. For a streamed turn this
             * arrives after the deltas and is authoritative, so it also repairs
             * any drift. */
            onReply: r => guard('onReply', () => {
                if (this._dead || !alive(this._answerLabel))
                    return;
                this._answerText = r.text ?? this._answerText;
                this._fill(this._answerLabel, this._answerText);
                this._scrollToEnd();
            }),
            /* "starting the model…", "read tools — this one does not stream",
             * "stopped: <reason>". Shown where the speed normally sits. */
            onStatus: st => guard('onStatus', () => {
                if (this._dead || !alive(this._speed))
                    return;
                this._speed.text = st.message ?? '';
                this._speed.show();
            }),
            onError: e => guard('onError', () => {
                this._cancelChat = null;
                this._stopBtn.hide();
                if (this._dead)
                    return;
                this._speed.text = '';
                this._addTool(`error: ${e.message ?? e}`);
                this._scrollToEnd();
            }),
            onDone: d => guard('onDone', () => {
                this._cancelChat = null;
                this._stopBtn.hide();
                if (this._dead)
                    return;
                if (d.state)
                    this._renderState(d.state);
                this._scrollToEnd();
            }),
        });
    }

    _stopChat() {
        const cancel = this._cancelChat;
        this._cancelChat = null;
        if (cancel)
            cancel();
        if (alive(this._speed))
            this._speed.text = '';
        if (alive(this._stopBtn))
            this._stopBtn.hide();
    }

    _disarmClear() {
        this._clearArmed = false;
        if (alive(this._clearBtn)) {
            this._clearBtn.label = 'Clear';
            this._clearBtn.remove_style_class_name('d1ai-clear-armed');
        }
    }

    _onClear() {
        /* Two presses. The conversation is shared with `ai chat` and nothing in
         * this hub is pushed anywhere, so a stray click must not delete it. */
        if (!this._clearArmed) {
            this._clearArmed = true;
            this._clearBtn.label = 'Sure?';
            this._clearBtn.add_style_class_name('d1ai-clear-armed');
            return;
        }
        this._disarmClear();

        /* Stop first: clearing a conversation while it is still being written
         * to is contradictory, and it is what left a stream writing into a band
         * that the re-render had just destroyed. */
        this._stopChat();

        /* /api/clear already returns {ok, state}, so render THAT rather than
         * firing a second request. The follow-up GET was a race: it could fail
         * transiently and paint "could not reach D1-AI" over a healthy service,
         * leaving the entry disabled with nothing to retry it. */
        this._client.clear()
            .then(res => guard('post-clear', () => {
                if (this._dead)
                    return;
                if (res?.state)
                    this._renderState(res.state);
                this._renderTurns([]);
            }))
            .catch(e => guard('clear-failed', () => {
                if (this._dead)
                    return;
                /* A failed clear is not a dead service — say so without
                 * disabling the entry. */
                this._addTool(`could not clear: ${e.message ?? e}`);
            }));
    }

    /* ---------------------------------------------------------- teardown --- */

    destroy() {
        this._dead = true;
        this._stopChat();
        this._client?.destroy();
        this._client = null;
        if (this._sessionId) {
            Main.sessionMode.disconnect(this._sessionId);
            this._sessionId = 0;
        }
        if (this._openId) {
            this.menu.disconnect(this._openId);
            this._openId = 0;
        }
        super.destroy();
    }
});
