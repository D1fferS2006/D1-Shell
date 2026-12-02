/* D1-Shell voice typing — text to key presses. Pure: no imports at all, so it
 * is tested under plain gjs with the REAL Clutter.unicode_to_keysym passed in.
 *
 * Each character becomes one keyval press + release; Mutter's virtual keyboard
 * finds the key and adds Shift/AltGr for capitals and symbols itself (to be
 * confirmed on GNOME 50 in the real-shell test). A spoken "new line" arrives as
 * "\n" and is typed as Shift+Enter (agreed 2026-11-02): a plain Enter would send
 * a chat message or run a terminal command.
 */
export const KEY_RETURN = 0xff0d;
export const KEY_SHIFT_L = 0xffe1;

/* Returns {keys: [[keyval, pressed], ...], missing: [chars with no keysym]}. */
export function textToKeys(text, toKeysym) {
    const keys = [];
    const missing = [];
    for (const ch of text) {
        if (ch === '\n') {
            keys.push([KEY_SHIFT_L, true], [KEY_RETURN, true], [KEY_RETURN, false], [KEY_SHIFT_L, false]);
            continue;
        }
        if (ch === '\r')
            continue;
        const keyval = toKeysym(ch.codePointAt(0));
        if (!keyval) {
            missing.push(ch);
            continue;
        }
        keys.push([keyval, true], [keyval, false]);
    }
    return {keys, missing};
}
