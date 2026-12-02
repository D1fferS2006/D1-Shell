# D1-Shell

A hand-built GNOME Shell extension for my own Fedora desktop (GNOME Shell 50, Wayland).
Stock GNOME stays mostly as it is; this adds a few tweaks and tools on top.

All the code was written by Claude Code; I directed the design, made the decisions and reviewed the work.

## Features

| Feature | What it does | State |
|---|---|---|
| Panel islands | Transparent top panel with three rounded "islands" | On |
| Look-only workspace dots | The left-corner dots stay, but never open the overview | On |
| Keep Awake | Panel tile: off / screen may turn off but no suspend / fully awake | On |
| Voice typing (`Super+V`) | Offline speech-to-text typed into the focused window; a dot shows the state, a bubble shows words as they form | On |
| System info | CPU temperature, RAM used and disk free in the panel, with a dropdown of big-number tiles | On |
| Corner window | Pins a small window in a screen corner for a local AI tool | On |
| AI chat dropdown (`Super+C`) | Dropdown chat for a local LLM on `127.0.0.1:8088` | Off, code kept |
| Shortcuts panel (`Super+/`) | Cheat sheets for the current app (`cheat-sheets/`) | Off, code kept |

## Layout

```
d1-shell@d1ffers/   the extension (GNOME 45+ ES modules)
voice/              Python helper for voice typing (moonshine-voice), talks JSON lines to the extension
tests/              gjs and Python tests
```

## Install

```
ln -s "$PWD/d1-shell@d1ffers" ~/.local/share/gnome-shell/extensions/
glib-compile-schemas d1-shell@d1ffers/schemas/
# log out and back in (Wayland), then:
gnome-extensions enable d1-shell@d1ffers
```

**Voice typing** needs a Python venv with [`moonshine-voice`](https://github.com/moonshine-ai/moonshine).
The paths are set for my machine in `d1-shell@d1ffers/voicehelper.js`
(`DEFAULT_PYTHON` = `~/Apps/d1-voice/venv/bin/python`, `DEFAULT_SCRIPT` = `~/D1fferS/D1-Shell/voice/d1voice.py`);
change them to match yours.

If something goes wrong: `gnome-extensions disable d1-shell@d1ffers`, or from a text console
`gsettings set org.gnome.shell disable-user-extensions true`.

## Tests

The extension is tested under plain `gjs` before it is loaded into the live shell. Shell-only imports
(`resource:///`, `gi://St` …) are swapped for stubs.

```
cd tests && python3 prep.py && gjs -m test_panel.js && gjs -m test_ext.js && gjs -m test_shortcutdata.js
cd tests/sysinfo && gjs -m test_sysinfodata.js
cd tests/voice && python3 test_shaper.py
# UI tests need the mutter typelibs:
GI_TYPELIB_PATH=/usr/lib64/mutter-18 LD_LIBRARY_PATH=/usr/lib64/mutter-18 gjs -m test_sysinfo_ui.js
```

`test_d1voice.py` and `test_voicehelper.js` need the voice venv and recorded WAV files.
Some shortcuts-panel tests fail at the moment; that feature is switched off.

## License

MIT
