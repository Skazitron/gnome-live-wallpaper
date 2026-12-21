import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {Gallery} from './lib/gallery.js';
import {wallpaperFolder} from './lib/playlist.js';
import {ScreenRows} from './lib/screenRows.js';

const CSS = `.live-wallpaper-mark {
    background: var(--accent-bg-color); color: var(--accent-fg-color); border-radius: 99px; padding: 4px;
}`;

export default class LiveWallpaperPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const css = new Gtk.CssProvider();
        css.load_from_string(CSS);
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.set_default_size(760, 820);
        window.add(page);
        page.add(this._wallpapers(window, settings));
        page.add(this._timer(settings));
        page.add(this._power(settings));
    }

    _wallpapers(window, settings) {
        const group = new Adw.PreferencesGroup({title: 'Wallpapers', description: 'Click one to show it now'});
        const folder = new Adw.ActionRow({title: 'Folder'});
        const update = () => {
            folder.subtitle = GLib.markup_escape_text(
                wallpaperFolder(settings).replace(GLib.get_home_dir(), '~'), -1);
        };
        const id = settings.connect('changed::folder', update);
        folder.connect('destroy', () => settings.disconnect(id));
        update();

        const open = new Gtk.Button({label: 'Open', valign: Gtk.Align.CENTER});
        open.connect('clicked', () => {
            const path = wallpaperFolder(settings);
            GLib.mkdir_with_parents(path, 0o755);
            Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(path, null), null);
        });
        folder.add_suffix(open);
        const choose = new Gtk.Button({label: 'Change…', valign: Gtk.Align.CENTER});
        choose.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Choose a folder with wallpapers',
                initial_folder: Gio.File.new_for_path(wallpaperFolder(settings)),
            });
            dialog.select_folder(window, null, (_dialog, result) => {
                try {
                    settings.set_string('folder', dialog.select_folder_finish(result).get_path());
                } catch (e) {
                    if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        throw e;
                }
            });
        });
        folder.add_suffix(choose);
        group.add(folder);
        const screens = new ScreenRows(settings);
        group.add(screens.screenRow);
        group.add(screens.modeRow);
        group.add(new Gtk.Box({margin_top: 12})); // Space between the rows and the thumbnails.
        group.add(new Gallery(settings, screens));
        return group;
    }

    _timer(settings) {
        const group = new Adw.PreferencesGroup({title: 'Change automatically'});
        const rotate = this._switch(group, settings, 'rotate', 'Change the wallpaper on a timer');
        const interval = this._number(group, settings, 'interval', 'Minutes between wallpapers',
            {lower: 1, upper: 1440, step_increment: 1, page_increment: 10});
        const shuffle = this._switch(group, settings, 'shuffle', 'Random order');
        for (const row of [interval, shuffle])
            rotate.bind_property('active', row, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        this._number(group, settings, 'fade-seconds', 'Seconds to fade between wallpapers',
            {lower: 0, upper: 10, step_increment: 0.5, page_increment: 1}, 1);
        return group;
    }

    _power(settings) {
        const group = new Adw.PreferencesGroup({title: 'Save power'});
        this._switch(group, settings, 'pause-hidden', 'Pause while windows cover it',
            'On each screen. Also leaves the graphics card alone while you play a full-screen game');
        this._switch(group, settings, 'limit-fps', 'Limit to 30 frames per second',
            'Nearly halves the cost of 60 fps videos. Others stay as they are');
        this._switch(group, settings, 'slow-on-battery', 'Slow down on battery',
            'Shows at most about 15 frames per second');
        this._switch(group, settings, 'pause-on-battery', 'Pause on battery',
            'The wallpaper still changes on the timer, but doesn\'t move');
        return group;
    }

    _switch(group, settings, key, title, subtitle = '') {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        return row;
    }

    _number(group, settings, key, title, range, digits = 0) {
        const row = new Adw.SpinRow({title, digits, adjustment: new Gtk.Adjustment(range)});
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        return row;
    }
}
