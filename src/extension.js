import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Backdrop} from './lib/backdrop.js';
import {Controller} from './lib/controller.js';
import {Indicator} from './lib/quickToggle.js';

// Stays enabled while the screen is locked (see session-modes in metadata.json), but only to keep
// a still of the wallpaper in place. Otherwise the normal one would show for a moment after unlocking.
export default class LiveWallpaperExtension extends Extension {
    enable() {
        this._backdrop = new Backdrop();
        Main.sessionMode.connectObject('updated', () => this._sync(), this);
        this._sync();
    }

    disable() {
        Main.sessionMode.disconnectObject(this);
        this._stop();
        this._backdrop.destroy();
        this._backdrop = null;
    }

    _sync() {
        if (Main.sessionMode.isLocked)
            this._stop();
        else if (!this._controller)
            this._start();
    }

    _start() {
        const settings = this.getSettings();
        this._controller = new Controller(settings, this.path, this._backdrop);
        this._indicator = new Indicator(settings, this._controller, () => this.openPreferences());
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    _stop() {
        this._indicator?.destroy();
        this._indicator = null;
        this._controller?.destroy();
        this._controller = null;
    }
}
