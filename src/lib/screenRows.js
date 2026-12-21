// The rows of the settings window that choose a screen and what it shows. The gallery is about
// the same screen.
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

import {Mode, readChoices, screenIds, writeChoices} from './screens.js';

const MODES = [
    [Mode.FOLLOW, 'Follow the timer', 'The same wallpaper as all screens that do'],
    [Mode.OWN, 'Its own rotation', 'Changes along with the others, but to a different wallpaper'],
    [Mode.FIXED, 'Always this one', 'Click the one to keep. It won\'t come up on other screens'],
];
const DISPLAYS = ['org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig'];

/** The connected screens as {id, name}, from left to right. */
async function listScreens() {
    const reply = await new Promise((resolve, reject) => {
        Gio.DBus.session.call(...DISPLAYS, 'GetCurrentState', null, null, Gio.DBusCallFlags.NONE, -1, null,
            (bus, result) => {
                try {
                    resolve(bus.call_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
    });
    const [, monitors, areas] = reply.recursiveUnpack();
    const titles = new Map(monitors.map(([[connector], , properties]) => [connector, properties['display-name']]));
    // Screens that show the same thing count as one.
    const screens = areas.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , , , , [[connector, vendor, product, serial]]]) =>
        ({connector, vendor, product, serial, title: titles.get(connector) ?? connector}));
    const ids = screenIds(screens);
    return screens.map(({connector, title}, i) => ({
        id: ids[i],
        name: screens.filter(s => s.title === title).length > 1 ? `${title} (${connector})` : title,
    }));
}

/** Emits 'changed' when another screen is selected, or when it shows another wallpaper. */
export const ScreenRows = GObject.registerClass({
    Signals: {'changed': {}},
}, class ScreenRows extends GObject.Object {
    _init(settings) {
        super._init();
        this._settings = settings;
        this._screens = [];
        this._id = null;
        this.screenRow = new Adw.ComboRow({title: 'Screen', visible: false});
        this.modeRow = new Adw.ComboRow({
            title: 'Wallpaper on this screen',
            model: Gtk.StringList.new(MODES.map(([, title]) => title)),
            visible: false,
        });
        this.screenRow.connect('notify::selected', () => {
            if (this._isUpdating)
                return;
            this._id = this._screens[this.screenRow.selected]?.id ?? null;
            this._update();
        });
        this.modeRow.connect('notify::selected', () => {
            if (!this._isUpdating)
                this._setMode(MODES[this.modeRow.selected][0]);
        });

        const ids = ['current', 'screens'].map(key => settings.connect(`changed::${key}`, () => this._update()));
        const load = () => listScreens().then(screens => this._setScreens(screens)).catch(console.error);
        const [name, path, iface] = DISPLAYS;
        const signalId = Gio.DBus.session.signal_subscribe(name, iface, 'MonitorsChanged', path, null,
            Gio.DBusSignalFlags.NONE, load);
        this.screenRow.connect('destroy', () => {
            ids.forEach(id => settings.disconnect(id));
            Gio.DBus.session.signal_unsubscribe(signalId);
        });
        load();
    }

    /** The file name of the wallpaper on the selected screen. */
    get wallpaper() {
        return this._choice?.name ?? this._settings.get_string('current');
    }

    /** Shows a wallpaper on the selected screen, and on those that go along with it. */
    show(name) {
        if (this._choice)
            this._choose({mode: this._choice.mode, name});
        else
            this._settings.set_string('current', name);
    }

    get _choice() {
        return readChoices(this._settings).get(this._id);
    }

    _choose(choice) {
        const choices = readChoices(this._settings);
        if (choice)
            choices.set(this._id, choice);
        else
            choices.delete(this._id);
        writeChoices(this._settings, choices);
    }

    _setMode(mode) {
        if (mode === Mode.FOLLOW)
            this._choose(null);
        else // Without a name, the extension picks one that isn't on another screen.
            this._choose({mode, name: mode === Mode.FIXED ? this.wallpaper : ''});
    }

    _setScreens(screens) {
        this._screens = screens;
        if (!screens.some(({id}) => id === this._id))
            this._id = screens[0]?.id ?? null;
        this._isUpdating = true;
        this.screenRow.model = Gtk.StringList.new(screens.map(({name}) => name));
        this.screenRow.selected = screens.findIndex(({id}) => id === this._id);
        this._isUpdating = false;
        this._update();
    }

    _update() {
        const selected = Math.max(0, MODES.findIndex(([mode]) => mode === this._choice?.mode));
        this._isUpdating = true;
        this.modeRow.selected = selected;
        this._isUpdating = false;
        this.modeRow.subtitle = MODES[selected][2];
        this.screenRow.visible = this._screens.length > 1;
        // With a single screen there's nothing to tell apart, but a choice can be left from before.
        this.modeRow.visible = this._screens.length > 1 || selected > 0;
        this.emit('changed');
    }
});
