// A plain window to cover the wallpaper with.
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

Gtk.init();
const window = new Gtk.Window({title: 'cover', default_width: 400, default_height: 300});
if (ARGV[0] === 'maximized')
    window.maximize();
else if (ARGV[0] === 'fullscreen')
    window.fullscreen();
window.present();
new GLib.MainLoop(null, false).run();
