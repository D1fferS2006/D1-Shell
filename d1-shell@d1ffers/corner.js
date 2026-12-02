/* D1-Shell — feature #6: the "corner window" for D1-AI's web tabs.
 *
 * D1-AI drives Gemini / Claude / ChatGPT tabs in Chrome. GNOME stops sending
 * frame callbacks to a window that is fully covered (or on another workspace),
 * so Chrome stops drawing and the sites stall. D1-AI's Chrome extension
 * (v0.23+, cornerWindow() in background.js) therefore opens ONE small normal
 * Chrome window holding the site tabs. On Wayland Chrome cannot position or pin
 * its own window, so this file does it, once per window:
 *
 *   1. Always on Top      Meta.Window.make_above()
 *   2. All workspaces     Meta.Window.stick()
 *   3. Bottom-right       Meta.Window.move_frame() into the primary monitor's
 *                         work area, only VISIBLE_WIDTH px of it on screen
 *
 * Keeping it out of Alt+Tab / the dock is NOT done: `skip-taskbar` is
 * read-only in Meta-18 (flags READABLE only, no setter) — checked in the
 * typelib, so there is no cheap, safe way.
 *
 * Every API below was read out of the installed Meta-18.typelib (GNOME 50.4),
 * and cross-checked against how the shell's own JS uses it (windowMenu.js for
 * make_above/stick, keyboard.js for move_frame(true, …) and grab-op-begin),
 * not recalled.
 *
 * No shell (`resource:///`) imports and `global` is never touched: the display
 * is passed in, so a stub harness can drive this under plain gjs.
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

/* ---- Tuning knobs — change these after a real test, from the log lines. ---- */

/* Chrome is asked for 300×175 and clamps the width up to its own minimum
 * (532 on the user's screen, 2026-09-30). Google sign-in popups are ~500×600,
 * so the height limit keeps them out. */
export const MAX_WIDTH = 560;
export const MAX_HEIGHT = 400;

/* Gap between the window and the work area's bottom edge, logical px. */
export const MARGIN = 14;

/* Only this much of the window's width stays on screen; the rest runs past
 * the right edge, so a 532-wide window looks 300 wide (the user's pick,
 * 2026-09-30). The page still counts as drawn: a test by hand kept Gemini and
 * Claude working with ~230 px past the edge and a 30–48 px page. Skipped when
 * a monitor sits to the right, where the cut-off part would show. */
export const VISIBLE_WIDTH = 300;

/* How long after its first frame a Chrome window may still settle its size
 * (it can map at one size then resize). A one-shot timer, not a poll. */
export const SETTLE_MS = 2000;

/* Class / app-id match. On this machine Chrome 154 runs with
 * --ozone-platform=wayland and the installed google-chrome.desktop says
 * StartupWMClass=google-chrome, so the xdg app_id (what get_wm_class() returns
 * for a Wayland window) is expected to be "google-chrome". That could not be
 * read from the live session (Introspect.GetWindows is AccessDenied), so the
 * match is a case-insensitive "chrome" anywhere in any of the ids. */
const CLASS_RE = /chrome/i;

/* Small Chrome windows that are not ours. Picture-in-picture is a small
 * toplevel too. */
const TITLE_EXCLUDE_RE = /picture[\s-]*in[\s-]*picture/i;

const TAG = '[d1-shell corner]';

function log(msg) {
    console.log(`${TAG} ${msg}`);
}

export class CornerWindow {
    /* display: global.display (a Meta.Display). */
    constructor(display) {
        this._display = display;
        this._tracked = new Map();      /* Meta.Window → per-window state */
        this._createdId = display.connect('window-created', (_d, win) => {
            try {
                this._watch(win);
            } catch (e) {
                log(`window-created handler failed — ${e}`);
            }
        });
        this._grabId = display.connect('grab-op-begin', (_d, win) => {
            /* The user started dragging/resizing: never touch that window
             * again, even inside its settle period. */
            const st = win ? this._tracked.get(win) : null;
            if (st)
                st.userGrabbed = true;
        });

        /* A corner window that already exists (Chrome restored before the
         * extension enabled): judge it straight away, it has long since drawn. */
        try {
            for (const actor of this._existingActors())
                this._consider(actor.get_meta_window(), 'existing');
        } catch (e) {
            log(`scan of existing windows failed — ${e}`);
        }
    }

    _existingActors() {
        return typeof global !== 'undefined' && global.get_window_actors
            ? global.get_window_actors()
            : [];
    }

    /* Called for every new window. Its class and size are NOT known yet on
     * Wayland (the MetaWindow exists before the client's first commit sets
     * app_id and size), so the decision waits for the first frame. */
    _watch(win) {
        if (!win || win.is_override_redirect?.())
            return;

        const st = this._state(win);
        const actor = win.get_compositor_private();
        if (actor) {
            st.actor = actor;
            st.firstFrameId = actor.connect('first-frame', () => {
                this._dropFirstFrame(st);
                this._safely(() => this._consider(win, 'first-frame'));
            });
        } else {
            /* Fallback if the actor isn't there yet: the window's own
             * 'shown' signal, once. */
            st.shownId = win.connect('shown', () => {
                this._dropShown(win, st);
                this._safely(() => this._consider(win, 'shown'));
            });
        }
    }

    _state(win) {
        let st = this._tracked.get(win);
        if (st)
            return st;
        st = {
            actor: null, firstFrameId: 0, shownId: 0,
            sizeId: 0, unmanagedId: 0, settleId: 0,
            placed: false, userGrabbed: false, settleDone: false, lastLog: '',
        };
        st.unmanagedId = win.connect('unmanaged', () => this._forget(win));
        this._tracked.set(win, st);
        return st;
    }

    /* The decision. `why` is only for the log. */
    _consider(win, why) {
        const st = this._tracked.get(win) ?? this._state(win);
        const info = this._describe(win);

        if (!info.chrome) {
            this._forget(win);      /* not Chrome: stop caring, silently */
            return;
        }

        if (st.userGrabbed) {
            /* The user has moved or resized it: their call from now on. */
        } else if (info.small) {
            if (!st.placed)
                this._place(win, st, info, why);
            else
                this._anchor(win, info, why);   /* resized in its settle time */
        } else {
            /* Same verdict again during the settle period: say it once. */
            const line = `"${info.title}" class=${info.cls} type=${info.type} ` +
                `${info.w}×${info.h} — ${info.reason}`;
            if (line !== st.lastLog)
                log(`not matched (${why}): ${line}`);
            st.lastLog = line;
        }

        /* Within the settle period Chrome may still resize it: listen for that,
         * then stop listening for good. Only armed once per window. */
        if (!st.settleId && !st.settleDone) {
            st.sizeId = win.connect('size-changed', () =>
                this._safely(() => this._consider(win, 'size-changed')));
            st.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
                st.settleId = 0;
                st.settleDone = true;
                this._forget(win);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _describe(win) {
        const ids = [
            win.get_wm_class?.(),
            win.get_wm_class_instance?.(),
            win.get_gtk_application_id?.(),
            win.get_sandboxed_app_id?.(),
        ].filter(Boolean);
        const title = win.get_title?.() ?? '';
        const rect = win.get_frame_rect();
        const type = win.get_window_type();
        const info = {
            title,
            cls: ids.join('|') || '(none)',
            type,
            w: rect.width,
            h: rect.height,
            chrome: ids.some(id => CLASS_RE.test(id)),
            small: false,
            reason: '',
        };
        if (type !== Meta.WindowType.NORMAL)
            info.reason = 'not a normal window';
        else if (win.get_transient_for?.())
            info.reason = 'transient (a dialog of another window)';
        else if (TITLE_EXCLUDE_RE.test(title))
            info.reason = 'excluded title';
        else if (rect.width > MAX_WIDTH || rect.height > MAX_HEIGHT)
            info.reason = `larger than ${MAX_WIDTH}×${MAX_HEIGHT}`;
        else if (win.is_fullscreen?.() || win.is_maximized?.())
            info.reason = 'maximized / fullscreen';
        else
            info.small = true;
        return info;
    }

    _place(win, st, info, why) {
        st.placed = true;
        try {
            if (!win.is_above())
                win.make_above();
        } catch (e) {
            log(`make_above failed — ${e}`);
        }
        try {
            if (!win.is_on_all_workspaces())
                win.stick();
        } catch (e) {
            log(`stick failed — ${e}`);
        }
        const where = this._anchor(win, info, null);
        log(`matched (${why}): "${info.title}" class=${info.cls} ${info.w}×${info.h} ` +
            `→ above, on all workspaces, moved to ${where}`);
    }

    /* Bottom right of the primary monitor's work area, MARGIN px up from the
     * bottom, with only VISIBLE_WIDTH px of it on screen (the rest past the
     * right edge). With a monitor to the right, the whole window stays on
     * screen, MARGIN px in. Returns "x,y" for the log, plus where GNOME
     * really put it (it may hold a window back from the edge). */
    _anchor(win, info, why) {
        const monitor = this._display.get_primary_monitor();
        const area = win.get_work_area_for_monitor(monitor);
        const rect = win.get_frame_rect();
        const cut = !this._monitorToTheRight(monitor) && rect.width > VISIBLE_WIDTH;
        const x = cut
            ? area.x + area.width - VISIBLE_WIDTH
            : Math.max(area.x, area.x + area.width - rect.width - MARGIN);
        const y = Math.max(area.y, area.y + area.height - rect.height - MARGIN);
        if (rect.x !== x || rect.y !== y)
            win.move_frame(true, x, y);
        const got = win.get_frame_rect();
        const where = `${x},${y}${cut ? ` (${VISIBLE_WIDTH} px on screen)` : ''}` +
            (got.x !== x || got.y !== y ? `, GNOME put it at ${got.x},${got.y}` : '');
        if (why)
            log(`re-anchored (${why}): "${info.title}" ${rect.width}×${rect.height} → ${where}`);
        return where;
    }

    _monitorToTheRight(primary) {
        const n = this._display.get_n_monitors?.() ?? 1;
        if (n < 2)
            return false;
        const p = this._display.get_monitor_geometry(primary);
        for (let i = 0; i < n; i++) {
            if (i === primary)
                continue;
            const m = this._display.get_monitor_geometry(i);
            if (m.x >= p.x + p.width && m.y < p.y + p.height && m.y + m.height > p.y)
                return true;
        }
        return false;
    }

    _safely(fn) {
        try {
            fn();
        } catch (e) {
            log(`handler failed — ${e}`);
        }
    }

    _dropFirstFrame(st) {
        if (st.firstFrameId && st.actor)
            st.actor.disconnect(st.firstFrameId);
        st.firstFrameId = 0;
    }

    _dropShown(win, st) {
        if (st.shownId)
            win.disconnect(st.shownId);
        st.shownId = 0;
    }

    /* Drop every signal and timer held for one window. */
    _forget(win) {
        const st = this._tracked.get(win);
        if (!st)
            return;
        this._tracked.delete(win);
        try {
            this._dropFirstFrame(st);
            this._dropShown(win, st);
            if (st.sizeId)
                win.disconnect(st.sizeId);
            if (st.unmanagedId)
                win.disconnect(st.unmanagedId);
        } catch (e) {
            /* A window already finalized during shutdown — nothing to undo. */
        }
        st.sizeId = st.unmanagedId = 0;
        if (st.settleId)
            GLib.source_remove(st.settleId);
        st.settleId = 0;
    }

    /* Placement already applied is left alone on purpose: a window that is
     * Always on Top in the corner stays so until the user changes it. */
    destroy() {
        for (const win of [...this._tracked.keys()])
            this._forget(win);
        if (this._createdId)
            this._display.disconnect(this._createdId);
        if (this._grabId)
            this._display.disconnect(this._grabId);
        this._createdId = this._grabId = 0;
    }
}
