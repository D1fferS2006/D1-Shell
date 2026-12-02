/* D1-Shell — the "keep awake" mechanism, kept free of any GNOME Shell imports
 * so it can be tested standalone with plain `gjs` against the real session bus.
 *
 * It asks org.gnome.SessionManager for an inhibitor. Verified signature on
 * GNOME 50.4 (`gdbus introspect`, not recalled):
 *     Inhibit(s app_id, u ignored, s reason, u flags) -> u cookie
 *     Uninhibit(u cookie)
 *     IsInhibited(u flags) -> b
 *     GetInhibitors() -> ao
 *
 * The 2nd argument is named `ignored` on 50.x (historically toplevel_xid) —
 * pass 0.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BUS_NAME = 'org.gnome.SessionManager';
const OBJECT_PATH = '/org/gnome/SessionManager';
const IFACE = 'org.gnome.SessionManager';

/* Used only by the release guard below. Introspected on GNOME 50.4, not
 * recalled:
 *     GetIdletime() -> t          milliseconds since the last input event
 *     AddUserActiveWatch() -> u   one-shot; fires on the next real input
 *     RemoveWatch(u id)
 *     signal WatchFired(u id)
 */
const IDLE_BUS_NAME = 'org.gnome.Mutter.IdleMonitor';
const IDLE_OBJECT_PATH = '/org/gnome/Mutter/IdleMonitor/Core';
const IDLE_IFACE = 'org.gnome.Mutter.IdleMonitor';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';

/* Idle actions that can't interrupt a running job. Everything else the enum
 * allows — suspend, hibernate, interactive, shutdown, logout — can, so the
 * guard treats them all as risky rather than testing for 'suspend' alone. */
const HARMLESS_IDLE_ACTIONS = ['nothing', 'blank'];

/* Re-arming a watch whose deadline has only just passed is the same race, so
 * "about to expire" counts as expired. */
const EXPIRY_MARGIN_SECONDS = 10;

/* Inhibit flags are a bitmask: 1 logout · 2 user switch · 4 suspend · 8 idle
 * · 16 automount. Re-verified against gsm-inhibitor-flag.h in gnome-session
 * 50.1, which is the build installed here.
 *
 * The two sets we use, and why they differ:
 *
 *   SUSPEND_ONLY (4) — "screen off, jobs keep running". gsd-power gates its
 *       idle-suspend watch on the SUSPEND bit alone: is_action_inhibited()
 *       leaves timeout_sleep at 0, so the sleep watch is never armed. Blanking
 *       is gated on the IDLE bit, in a separate watch. Dropping bit 8 therefore
 *       lets the display power down on its normal idle-delay timer while the
 *       machine never sleeps — a compile keeps running in the dark. Suspend is
 *       actually stopped twice over, because gnome-session also translates this
 *       flag into a logind `sleep` lock (mode block-weak).
 *
 *   SUSPEND_AND_IDLE (12) — "fully awake". Bit 8 additionally stops the session
 *       ever being marked idle, which is what dims, blanks and locks the screen.
 *
 * The watches do NOT chain: each measures absolute idle time since the last
 * input event, so sleep-inactive-ac-timeout counts from last input, not from
 * when the screen blanked.
 *
 * IMPORTANT: SUSPEND_ONLY only works because metadata.json declares the
 * `unlock-dialog` session mode. Without it GNOME disables the extension the
 * moment the screen locks (extensionSystem.js defaults session-modes to
 * ['user']), which runs destroy() and releases the very inhibitor that is
 * supposed to be protecting the running job. Don't remove that key.
 */
export const NO_INHIBIT = 0;
export const SUSPEND_ONLY = 4;
export const SUSPEND_AND_IDLE = 4 | 8;

/* Shows up in `GetInhibitors()`, so make it say which mode is holding. */
function reasonFor(flags) {
    switch (flags) {
    case SUSPEND_ONLY:
        return 'D1-Shell: screen may sleep, jobs must keep running';
    case SUSPEND_AND_IDLE:
        return 'D1-Shell: screen stays on';
    default:
        return `D1-Shell: keep awake (flags ${flags})`;
    }
}

export class KeepAwake {
    constructor(appId = 'd1-shell') {
        this._appId = appId;
        this._cookie = 0;
        this._held = NO_INHIBIT;        /* flags actually held right now */
        this._desired = NO_INHIBIT;     /* flags we're converging towards */
        this._busy = false;             /* a D-Bus call is in flight */
        this._settled = [];
        this._destroyed = false;

        /* Release-guard state (see _releaseWhenSafe). */
        this._deferring = false;
        this._watchId = 0;
        this._watchSubId = 0;
        this._power = undefined;        /* lazily opened, null if unavailable */
    }

    get active() {
        return this._cookie !== 0;
    }

    /* Which flags we're holding — 0 when nothing is held. */
    get flags() {
        return this._held;
    }

    /* Converge on `flags`; NO_INHIBIT releases. onDone(error|null) fires once
     * the mechanism has actually settled on the requested state.
     *
     * Written as desired/held convergence rather than a queue of operations,
     * because clicking through the three modes faster than D-Bus can answer is
     * completely normal: only the latest request matters and the ones it
     * overtook are simply dropped. Switching between two non-zero flag sets
     * means release-then-inhibit, since a cookie's flags are fixed at Inhibit
     * time and there's no "change flags" call on the interface.
     */
    apply(flags, onDone) {
        if (this._destroyed) {
            onDone?.(null);
            return;
        }
        this._desired = flags;
        if (onDone)
            this._settled.push(onDone);

        /* A parked release is pointless once we're asked to inhibit again. */
        if (flags !== NO_INHIBIT && this._deferring)
            this._cancelDeferral();

        this._converge(null);
    }

    /* Convenience for the common case. */
    release(onDone) {
        this.apply(NO_INHIBIT, onDone);
    }

    _converge(error) {
        if (this._busy || this._deferring)
            return;                     /* the in-flight step re-enters us */

        if (error) {
            this._notify(error);
            return;
        }
        if (this._held === this._desired) {
            this._notify(null);
            return;
        }
        /* Any change away from a held inhibitor starts by giving it back —
         * but a *full* release is the one moment that needs the idle guard.
         * A mode switch doesn't: it re-inhibits immediately, so there is no
         * window for gsd-power to arm an expired watch in. */
        if (this._held !== NO_INHIBIT) {
            if (this._desired === NO_INHIBIT)
                this._releaseWhenSafe();
            else
                this._doRelease();
            return;
        }
        this._doInhibit(this._desired);
    }

    /* THE RELEASE GUARD.
     *
     * gsd-power does not re-check inhibitors when a sleep watch re-arms, and
     * the deadline it computes is `last input + sleep-inactive-*-timeout`. So
     * handing back a suspend inhibitor after more idle time than that timeout
     * arms an already-expired watch, and the machine suspends *instantly*
     * instead of after a fresh countdown.
     *
     * Rather than release into that, park the release on a Mutter user-active
     * watch: the next real input event resets the idle clock, and only then do
     * we let the inhibitor go. Nothing is lost by waiting — the whole point of
     * holding it is that the machine must not sleep unattended.
     */
    _releaseWhenSafe() {
        const risk = this._sleepRiskSeconds();
        if (risk === 0) {
            this._doRelease();          /* nothing would fire anyway */
            return;
        }

        this._deferring = true;
        this._idleSeconds(idle => {
            this._deferring = false;

            /* Overtaken while we were asking — let convergence re-decide. */
            if (this._desired !== NO_INHIBIT) {
                this._converge(null);
                return;
            }
            if (idle + EXPIRY_MARGIN_SECONDS < risk) {
                this._doRelease();      /* a re-armed watch gets a real deadline */
                return;
            }

            console.log(`D1-Shell: idle ${Math.round(idle)}s exceeds the ${risk}s sleep ` +
                'timeout — holding the inhibitor until the next input, so releasing ' +
                'it cannot suspend the machine on the spot');

            this._deferring = true;
            this._deferUntilActive(() => {
                this._deferring = false;
                if (this._desired !== NO_INHIBIT)
                    this._converge(null);
                else
                    this._doRelease();
            });
        });
    }

    /* Seconds of idle after which some sleep action would fire, or 0 if none is
     * configured. Both power sources are checked rather than guessing which one
     * applies, so this stays correct on a laptop too. */
    _sleepRiskSeconds() {
        if (this._power === undefined) {
            try {
                this._power = new Gio.Settings({schema_id: POWER_SCHEMA});
            } catch (e) {
                console.warn(`D1-Shell: no ${POWER_SCHEMA} schema, release guard off — ${e}`);
                this._power = null;
            }
        }
        if (!this._power)
            return 0;

        let soonest = 0;
        for (const source of ['ac', 'battery']) {
            const action = this._power.get_string(`sleep-inactive-${source}-type`);
            if (HARMLESS_IDLE_ACTIONS.includes(action))
                continue;
            const timeout = this._power.get_int(`sleep-inactive-${source}-timeout`);
            if (timeout <= 0)
                continue;
            soonest = soonest === 0 ? timeout : Math.min(soonest, timeout);
        }
        return soonest;
    }

    _idleSeconds(onDone) {
        Gio.DBus.session.call(
            IDLE_BUS_NAME, IDLE_OBJECT_PATH, IDLE_IFACE, 'GetIdletime',
            null, new GLib.VariantType('(t)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [milliseconds] = conn.call_finish(res).deepUnpack();
                    onDone(Number(milliseconds) / 1000);
                } catch (e) {
                    /* Can't tell how idle we are, so don't gamble on parking
                     * the release: an inhibitor we never hand back is the worse
                     * failure of the two. */
                    console.warn(`D1-Shell: GetIdletime failed, releasing unguarded — ${e}`);
                    onDone(0);
                }
            });
    }

    _deferUntilActive(onActive) {
        Gio.DBus.session.call(
            IDLE_BUS_NAME, IDLE_OBJECT_PATH, IDLE_IFACE, 'AddUserActiveWatch',
            null, new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                let id;
                try {
                    [id] = conn.call_finish(res).deepUnpack();
                } catch (e) {
                    console.warn(`D1-Shell: AddUserActiveWatch failed, releasing now — ${e}`);
                    onActive();
                    return;
                }
                this._watchId = id;
                this._watchSubId = Gio.DBus.session.signal_subscribe(
                    IDLE_BUS_NAME, IDLE_IFACE, 'WatchFired', IDLE_OBJECT_PATH,
                    null, Gio.DBusSignalFlags.NONE,
                    (bus, sender, path, iface, signal, params) => {
                        const [fired] = params.deepUnpack();
                        if (fired !== this._watchId)
                            return;
                        /* One-shot: it's already gone server-side, so drop the
                         * id before clearing or we'd RemoveWatch a stale one. */
                        this._watchId = 0;
                        this._cancelDeferral();
                        onActive();
                    });
            });
    }

    _cancelDeferral() {
        this._deferring = false;

        if (this._watchSubId) {
            Gio.DBus.session.signal_unsubscribe(this._watchSubId);
            this._watchSubId = 0;
        }
        if (this._watchId) {
            const id = this._watchId;
            this._watchId = 0;
            Gio.DBus.session.call(
                IDLE_BUS_NAME, IDLE_OBJECT_PATH, IDLE_IFACE, 'RemoveWatch',
                new GLib.Variant('(u)', [id]), null,
                Gio.DBusCallFlags.NONE, -1, null, null);
        }
    }

    _doInhibit(flags) {
        this._busy = true;

        Gio.DBus.session.call(
            BUS_NAME, OBJECT_PATH, IFACE, 'Inhibit',
            new GLib.Variant('(susu)', [this._appId, 0, reasonFor(flags), flags]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                this._busy = false;
                try {
                    [this._cookie] = conn.call_finish(res).deepUnpack();
                    this._held = flags;
                } catch (e) {
                    this._cookie = 0;
                    this._held = NO_INHIBIT;
                    this._converge(e);
                    return;
                }
                this._converge(null);
            });
    }

    _doRelease() {
        const cookie = this._cookie;
        /* Dropped before the call, so a failure can't leave us thinking we
         * still hold a cookie the session manager has already forgotten. */
        this._cookie = 0;
        this._held = NO_INHIBIT;

        if (cookie === 0) {
            this._converge(null);
            return;
        }
        this._busy = true;

        /* Deliberately NOT cancellable — a leaked inhibitor would keep the
         * machine awake with nothing on screen to explain why. */
        Gio.DBus.session.call(
            BUS_NAME, OBJECT_PATH, IFACE, 'Uninhibit',
            new GLib.Variant('(u)', [cookie]),
            null, Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                this._busy = false;
                try {
                    conn.call_finish(res);
                } catch (e) {
                    this._converge(e);
                    return;
                }
                this._converge(null);
            });
    }

    _notify(error) {
        const callbacks = this._settled;
        this._settled = [];
        for (const cb of callbacks)
            cb(error);
    }

    /* Diagnostic only — the toggle doesn't need these, the test does. */
    isInhibited(flags, onDone) {
        Gio.DBus.session.call(
            BUS_NAME, OBJECT_PATH, IFACE, 'IsInhibited',
            new GLib.Variant('(u)', [flags]),
            new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [inhibited] = conn.call_finish(res).deepUnpack();
                    onDone(null, inhibited);
                } catch (e) {
                    onDone(e, null);
                }
            });
    }

    /* Every inhibitor object path currently registered, ours included. */
    getInhibitors(onDone) {
        Gio.DBus.session.call(
            BUS_NAME, OBJECT_PATH, IFACE, 'GetInhibitors',
            null, new GLib.VariantType('(ao)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [paths] = conn.call_finish(res).deepUnpack();
                    onDone(null, paths);
                } catch (e) {
                    onDone(e, null);
                }
            });
    }

    /* Always releases before going away.
     *
     * Note what this deliberately does NOT do: cancel an in-flight Inhibit.
     * Cancelling the client call would not stop gnome-session creating the
     * inhibitor server-side, so it could strand one with no cookie left to
     * release it with. Instead we point `_desired` at nothing and let the
     * convergence loop hand it straight back when the call lands — the D-Bus
     * closure keeps this object alive long enough to finish the job.
     */
    destroy() {
        this._destroyed = true;
        this._settled = [];
        this._desired = NO_INHIBIT;
        this._cancelDeferral();

        if (this._busy)
            return;                     /* the landing call will release it */

        /* Deliberately NOT guarded by _releaseWhenSafe. destroy() runs on
         * logout, shutdown, or the extension being disabled — parking the
         * release on a user-active watch there risks never handing the
         * inhibitor back at all, and a permanently awake machine with nothing
         * on screen to explain why is the worse failure. The guard exists for
         * the mode-switch path, where the session carries on afterwards. */
        this._doRelease();
    }
}
