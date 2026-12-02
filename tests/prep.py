"""Make stubbed copies of the extension's shell-facing modules for the gjs harness.

Run from anywhere:  python3 prep.py && gjs -m test_panel.js && gjs -m test_ext.js && gjs -m test_shortcutdata.js
It rewrites the gi:// and resource:/// imports to ./stubs.js and writes panel.js,
shortcutpanel.js and extension.js next to this file (they are generated, don't edit them).
"""
import pathlib
HERE = pathlib.Path(__file__).resolve().parent
EXT = HERE.parent / 'd1-shell@d1ffers'
COMMON = [
    ("import St from 'gi://St';", "import {St} from './stubs.js';"),
    ("import Clutter from 'gi://Clutter';", "import {Clutter} from './stubs.js';"),
    ("import Shell from 'gi://Shell';", "import {Shell} from './stubs.js';"),
    ("import Meta from 'gi://Meta';", "import {Meta} from './stubs.js';"),
    ("import * as Main from 'resource:///org/gnome/shell/ui/main.js';", "import {Main} from './stubs.js';"),
    ("import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';", "import {PopupMenu} from './stubs.js';"),
    ("import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';", "import {BoxPointer} from './stubs.js';"),
    ("import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';", "import {Extension} from './stubs.js';"),
    ("from './shortcutdata.js'", f"from 'file://{EXT}/shortcutdata.js'"),
]
def stub(name):
    s = (EXT / name).read_text()
    for a, b in COMMON:
        s = s.replace(a, b)
    assert 'resource:///' not in s and 'gi://' not in s, f'{name}: unhandled import'
    return s
panel = stub('shortcutpanel.js')
(HERE / 'panel.js').write_text(panel)
(HERE / 'shortcutpanel.js').write_text(panel)
(HERE / 'extension.js').write_text(stub('extension.js'))
print('stubbed copies written')
