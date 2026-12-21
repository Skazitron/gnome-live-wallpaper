// The button in the system menu.
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const ICON = 'preferences-desktop-wallpaper-symbolic';

const Toggle = GObject.registerClass(
class LiveWallpaperToggle extends QuickMenuToggle {
    _init(settings, controller, openSettings) {
        super._init({title: 'Wallpaper', icon_name: ICON, toggle_mode: true});
        this._settings = settings;
        this._controller = controller;
        settings.bind('active', this, 'checked', Gio.SettingsBindFlags.DEFAULT);

        this.menu.setHeader(ICON, 'Live Wallpaper');
        this._next = this.menu.addAction('Next Wallpaper', () => controller.next());
        this._rotate = new PopupMenu.PopupSwitchMenuItem('', settings.get_boolean('rotate'));
        this._rotate.connect('toggled', (_item, on) => settings.set_boolean('rotate', on));
        this.menu.addMenuItem(this._rotate);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Wallpapers and Settings', openSettings);

        controller.connectObject('changed', () => this._update(), this);
        this._update();
    }

    _update() {
        const {status, names, error, canSkip} = this._controller;
        const minutes = this._settings.get_uint('interval');
        const name = names.map(n => n.replace(/\.[^.]+$/, '')).join(', ');
        this.subtitle = {
            off: null,
            empty: 'No wallpapers yet',
            error: error ?? 'Can\'t play these files',
            battery: 'Paused on battery',
            hidden: name,
            playing: name,
        }[status];
        this._next.setSensitive(canSkip && !['off', 'error'].includes(status));
        this._rotate.setToggleState(this._settings.get_boolean('rotate'));
        this._rotate.label.text = minutes === 1 ? 'Change Every Minute' : `Change Every ${minutes} Minutes`;
    }
});

export const Indicator = GObject.registerClass(
class LiveWallpaperIndicator extends SystemIndicator {
    _init(...args) {
        super._init();
        this.quickSettingsItems.push(new Toggle(...args));
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});
