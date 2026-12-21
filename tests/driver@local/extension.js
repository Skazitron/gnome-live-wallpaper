// Runs one scenario inside the throwaway shell and checks the result. See tests/run.sh.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import System from 'system';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'live-wallpaper@local';
const OUT = GLib.getenv('TEST_OUT');
const ROOT = GLib.getenv('ROOT');
const FOLDER = GLib.getenv('FOLDER');
// The colours of the test clips, and of the normal wallpaper below them.
const COLORS = {red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], normal: [255, 0, 255]};
const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));
const now = () => Math.floor(Date.now() / 1000);

export default class Driver extends Extension {
    enable() {
        if (this._started)
            return;
        this._started = true;
        this._log = [];
        this._enabledAt = Date.now();
        this._run().catch(e => this._check(`finished without an exception: ${e}\n${e.stack}`, false))
            .finally(() => {
                const file = `${OUT}/results.txt`;
                const earlier = GLib.file_test(file, GLib.FileTest.EXISTS)
                    ? new TextDecoder().decode(GLib.file_get_contents(file)[1]) : '';
                GLib.file_set_contents(file, `${earlier}${this._log.join('\n')}\n`);
                global.context.terminate();
            });
    }

    disable() {}

    async _run() {
        if (GLib.getenv('SCENARIO') === 'login')
            return this.login(GLib.getenv('ROUND'));
        await sleep(1500);
        Main.overview.hide();
        const seat = Clutter.get_default_backend().get_default_seat();
        this._mouse = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._settings = Main.extensionManager.lookup(UUID).stateObj.getSettings();
        return this[GLib.getenv('SCENARIO')]();
    }

    // Helpers

    get _controller() {
        return Main.extensionManager.lookup(UUID).stateObj._controller;
    }

    _check(name, ok, detail = '') {
        this._log.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`);
    }

    async _until(name, test, detail = () => '', timeout = 6000) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            // eslint-disable-next-line no-await-in-loop
            if (await test())
                return this._check(name, true);
            // eslint-disable-next-line no-await-in-loop
            await sleep(50);
        }
        return this._check(name, false, `(${await detail()})`);
    }

    async _colorAt(x, y) {
        const [color] = await new Promise((resolve, reject) => {
            new Shell.Screenshot().pick_color(x, y, (shot, result) => {
                try {
                    resolve(shot.pick_color_finish(result).filter(v => typeof v === 'object'));
                } catch (e) {
                    reject(e);
                }
            });
        });
        return [color.red, color.green, color.blue];
    }

    async _isColor(name, x, y) {
        const actual = await this._colorAt(x, y);
        return COLORS[name].every((v, i) => Math.abs(v - actual[i]) < 80);
    }

    /** Waits for a colour near the bottom left of a monitor, where there's no panel or window. */
    _expectColor(label, name, monitorIndex = 0, timeout = 6000) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        const [x, y] = [monitor.x + monitor.width * 0.4, monitor.y + monitor.height * 0.9];
        return this._until(label, () => this._isColor(name, x, y), () => this._colorAt(x, y), timeout);
    }

    /** Runs something, and checks that the normal wallpaper never shows meanwhile, not even faintly. */
    async _withoutNormal(label, action) {
        const seen = [];
        const start = Date.now();
        let count = 0;
        let done = false;
        const watch = async () => {
            while (!done) {
                for (const {x, y, width, height} of Main.layoutManager.monitors) {
                    // eslint-disable-next-line no-await-in-loop
                    const [r, g, b] = await this._colorAt(x + width * 0.4, y + height * 0.9).catch(() => [0, 0, 0]);
                    count++;
                    if (Math.min(r, b) > 40 && g < Math.min(r, b) / 2)
                        seen.push(`${Date.now() - start} ms: ${[r, g, b]}`);
                }
                // eslint-disable-next-line no-await-in-loop
                await sleep(5);
            }
        };
        const watching = watch();
        await action();
        done = true;
        await watching;
        this._check(`${label}, the normal wallpaper never shows`, !seen.length && count > 20,
            `${seen.length} of ${count} times: ${seen.slice(0, 3).join('; ')}`);
    }

    async _screenshot(name) {
        const stream = Gio.File.new_for_path(`${OUT}/${name}.png`)
            .replace(null, false, Gio.FileCreateFlags.NONE, null);
        await new Shell.Screenshot().screenshot(false, stream);
        stream.close(null);
    }

    /** Checks that the normal wallpaper doesn't peek out anywhere. */
    async _screenshotWithoutGaps(name) {
        await this._screenshot(name);
        const image = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${name}.png`);
        const [bytes, step] = [image.get_pixels(), image.get_n_channels()];
        let count = 0;
        for (let i = 0; i < bytes.length; i += step)
            count += bytes[i] > 200 && bytes[i + 2] > 200 && bytes[i + 1] < 40;
        this._check(`no gaps in ${name}.png`, !count, `${count} pixels of the normal wallpaper`);
    }

    _rendererPids() {
        const [, out] = GLib.spawn_command_line_sync(`pgrep -f renderer/main.js -P ${new Gio.Credentials().get_unix_pid()}`);
        return new TextDecoder().decode(out).trim().split('\n').filter(Boolean);
    }

    /** How much processor time the renderer uses, in clock ticks per second. */
    async _rendererLoad() {
        const ticks = () => {
            const [, stat] = GLib.file_get_contents(`/proc/${this._rendererPids()[0]}/stat`);
            const fields = new TextDecoder().decode(stat).split(' ');
            return Number(fields[13]) + Number(fields[14]);
        };
        const start = ticks();
        await sleep(1500);
        return (ticks() - start) / 1.5;
    }

    /** Whether the picture on a monitor changes by itself. */
    async _moves(monitorIndex) {
        const {x, y, width, height} = Main.layoutManager.monitors[monitorIndex];
        const pictures = [];
        for (const name of ['moves-1', 'moves-2']) {
            // eslint-disable-next-line no-await-in-loop
            await this._screenshot(name);
            pictures.push(GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${name}.png`)
                .new_subpixbuf(x, y + 100, width, height - 100).read_pixel_bytes().toArray());
            // eslint-disable-next-line no-await-in-loop
            await sleep(400);
        }
        return pictures[0].some((v, i) => Math.abs(v - pictures[1][i]) > 40);
    }

    _ourWindows() {
        return global.compositor.get_window_actors().filter(a => a.meta_window.wm_class?.startsWith('live-wallpaper-'));
    }

    _windowsFillMonitors() {
        const text = r => [r.x, r.y, r.width, r.height].join();
        const expected = Main.layoutManager.monitors.map(text).sort().join(' | ');
        const actual = () => this._ourWindows().map(a => text(a.meta_window.get_frame_rect())).sort().join(' | ');
        return this._until('windows fill their monitors', () => actual() === expected,
            () => `${actual()} instead of ${expected}`, 3000);
    }

    /** Runs something, and checks in every frame that the wallpaper isn't drawn over the desktop icons. */
    async _iconsStayVisible(label, action) {
        let [frames, covered, restacks] = [0, 0, 0];
        const paintId = global.stage.connect('before-paint', () => {
            const actors = global.window_group.get_children().filter(a => a.meta_window);
            const ours = this._ourWindows().map(a => actors.indexOf(a));
            const icons = actors.findIndex(a => a.meta_window.title?.startsWith('Desktop Icons'));
            frames++;
            if (ours.some(i => i > icons))
                covered++;
        });
        const restackId = global.display.connect('restacked', () => restacks++);
        await action();
        global.stage.disconnect(paintId);
        global.display.disconnect(restackId);
        this._check(`${label}, the wallpaper never covers the icons`, !covered && frames > 10 && restacks,
            `${covered} of ${frames} frames, ${restacks} restacks`);
    }

    async _openWindow(state) {
        const process = Gio.Subprocess.new(['gjs', '-m', `${ROOT}/tests/window.js`, state], 0);
        await this._until(`opened a ${state} window`,
            () => global.display.focus_window?.title === 'cover');
        return [process, global.display.focus_window];
    }

    async _click(x, y, button) {
        this._mouse.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
        await sleep(100);
        this._mouse.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.PRESSED);
        await sleep(50);
        this._mouse.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.RELEASED);
        await sleep(400);
    }

    // Scenarios

    async desktop() {
        const monitors = Main.layoutManager.monitors;
        this._check('has two monitors to test with', monitors.length === 2, monitors.length);
        await this._expectColor('shows on the first monitor', 'red', 0);
        await this._expectColor('shows on the second monitor', 'red', 1);
        const windows = this._ourWindows();
        this._check('one window per monitor', windows.length === 2, windows.length);
        // Hidden sessions start with this off. With it, the log tells which windows the shell would
        // send straight to the display. See run.sh.
        global.compositor.enable_unredirect();
        await this._windowsFillMonitors();
        this._check('not in Alt+Tab', !global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null).length);
        this._check('one renderer', this._rendererPids().length === 1, this._rendererPids());

        if (Main.layoutManager._bgManagers[0].backgroundActor._backgroundMenu && GLib.getenv('MODE') === 'user') {
            await this._click(300, 600, Clutter.BUTTON_SECONDARY);
            const menus = Main.layoutManager._bgManagers.map(m => m.backgroundActor._backgroundMenu);
            this._check('right-clicking the desktop opens its menu', menus.some(m => m.isOpen));
            menus.forEach(m => m.close());
        } else {
            const icons = global.compositor.get_window_actors().findIndex(a => a.meta_window.title?.startsWith('Desktop Icons'));
            const ours = Math.max(...this._ourWindows().map(a => global.compositor.get_window_actors().indexOf(a)));
            this._check('desktop icons are running', icons >= 0);
            this._check('desktop icons are above the wallpaper', ours < icons, `${ours} ${icons}`);
            await this._iconsStayVisible('when clicking the desktop', async () => {
                for (const [x, y] of [[300, 600], [700, 400], [monitors[1].x + 300, 500]])
                    await this._click(x, y, Clutter.BUTTON_PRIMARY);
            });
        }
        await this._screenshotWithoutGaps('desktop');

        Main.overview.show();
        await sleep(120);
        await this._screenshotWithoutGaps('overview-opening');
        await sleep(1000);
        await this._until('shows in the overview', () => this._isColor('red', monitors[0].width * 0.5, monitors[0].height * 0.5),
            () => this._colorAt(monitors[0].width * 0.5, monitors[0].height * 0.5), 1000);
        await this._screenshotWithoutGaps('overview');
        Main.overview.hide();
        await sleep(800);

        global.workspace_manager.append_new_workspace(false, global.get_current_time());
        await this._openWindow('normal');
        global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time());
        await sleep(100);
        await this._screenshotWithoutGaps('switching');
        await this._expectColor('shows while and after switching workspaces', 'red', 0, 100);
        await sleep(600);

        this._controller.next();
        await sleep(900);
        const halfway = await this._colorAt(monitors[0].width * 0.4, monitors[0].height * 0.9);
        this._check('fades from red to green', halfway[0] > 20 && halfway[1] > 20, halfway);
        await this._expectColor('shows the next one', 'green');
        await this._expectColor('also on the second monitor', 'green', 1);

        this._settings.set_boolean('active', false);
        await this._expectColor('turning it off shows the normal wallpaper', 'normal');
        await this._until('and stops the renderer', () => !this._rendererPids().length);
        this._settings.set_boolean('active', true);
        await this._expectColor('turning it on brings it back', 'green');
    }

    /** Like unplugging a screen, plugging it back in, and unplugging the other one. */
    async monitors() {
        const layouts = {
            'only the first screen': ['--logical-monitor --primary --monitor Meta-0', [1280]],
            'both screens again': ['--logical-monitor --primary --monitor Meta-0 ' +
                '--logical-monitor --monitor Meta-1 --right-of Meta-0', [1280, 1024]],
            'only the second screen': ['--logical-monitor --primary --monitor Meta-1', [1024]],
            'both, the other way around': ['--logical-monitor --primary --monitor Meta-1 ' +
                '--logical-monitor --monitor Meta-0 --right-of Meta-1', [1024, 1280]],
        };
        await this._expectColor('starts', 'red', 1, 15000);
        await this._until('there are stills', () => this._controller._backdrop._stills.size === 2);
        this._crashes = 0;
        this._controller._player.connect('crashed', () => this._crashes++);
        for (const [name, [args, widths]] of Object.entries(layouts)) {
            await this._withoutNormal(`while switching to ${name}`, async () => {
                GLib.spawn_command_line_async(`gdctl set ${args}`);
                await this._until(`switched to ${name}`, () => widths.length === Main.layoutManager.monitors.length &&
                    widths.every(w => Main.layoutManager.monitors.some(m => m.width === w)),
                () => Main.layoutManager.monitors.map(m => m.width).join());
                await sleep(1000);
            });
            await this._windowsFillMonitors();
            for (let i = 0; i < widths.length; i++)
                await this._expectColor(`shows on monitor ${i}`, 'red', i);
            await sleep(600);
            await this._screenshotWithoutGaps(name.replaceAll(/\W+/g, '-'));
        }
        await this._until('one renderer is left', () => this._rendererPids().length === 1, () => this._rendererPids());
        this._check('it never crashed', !this._crashes, this._crashes);
    }

    async lock() {
        await this._expectColor('starts', 'red');
        this._controller.next();
        await this._expectColor('moves on', 'green');
        await this._until('there are stills of it', () => this._controller._backdrop._stills.size === 2, undefined, 3000);
        const changed = this._settings.get_int64('last-change');
        const state = () => `extension state ${Main.extensionManager.lookup(UUID).state}, ` +
            `renderers ${this._rendererPids()}, windows ${this._ourWindows().length}, ${this._controller?.status}`;

        Main.screenShield.activate(false);
        await this._until('locking the screen stops the renderer', () => !this._rendererPids().length, state, 2000);
        await sleep(500);
        const backgrounds = Main.screenShield._dialog._bgManagers.map(m => m.backgroundActor.content.background);
        this._check('the lock screen keeps its own background', backgrounds.length && backgrounds.every(b => !b.path));
        await this._withoutNormal('while unlocking', async () => {
            Main.screenShield.deactivate(false);
            await this._until('unlocking starts it again', () => this._rendererPids().length === 1, state);
            await sleep(1200);
        });
        await this._expectColor('with the same wallpaper', 'green');
        this._check('and doesn\'t restart the timer', this._settings.get_int64('last-change') === changed);

        Main.extensionManager.disableExtension(UUID);
        await this._until('disabling stops the renderer', () => !this._rendererPids().length, state, 2000);
        await this._expectColor('and shows the normal wallpaper', 'normal', 0, 1500);
        await sleep(1000);
        Main.extensionManager.enableExtension(UUID);
        await this._until('enabling starts it again', () => this._rendererPids().length === 1, state);
        await this._expectColor('with the same wallpaper', 'green');
        await this._until('the video is back, and no other windows are left behind',
            () => this._ourWindows().length === Main.layoutManager.monitors.length, state);
        await this._screenshot('final');
    }

    /** Many changes in a row must never crash the renderer. */
    async stress() {
        await this._until('it runs', () => this._ourWindows().length, undefined, 15000);
        let crashes = 0;
        this._controller._player.connect('crashed', () => crashes++);
        for (let i = 0; i < 20; i++) {
            this._controller.next();
            // eslint-disable-next-line no-await-in-loop
            await sleep(100 + i * 50);
            this._controller._player?.update({paused: false, frozen: i % 2 ? [0, 1] : [], maxFps: 30});
            // eslint-disable-next-line no-await-in-loop
            await sleep(200);
        }
        this._check('no renderer crashed', !crashes, crashes);
        await this._until('only one renderer is left', () => this._rendererPids().length === 1,
            () => this._rendererPids(), 6000);
        const {ram, graphics} = this._memory(this._rendererPids()[0]);
        this._log.push(`     after 20 changes: ${ram.toFixed(0)} MB RAM, ${graphics.toFixed(0)} MB graphics`);
        this._check('memory does not grow', graphics < 70 && ram < 60, `${ram} ${graphics}`);
        await this._until('only the current windows are left', () => this._ourWindows().length === 2,
            () => this._ourWindows().length);
    }

    /** Copies that are cheaper to play. */
    async copies() {
        const folder = GLib.build_filenamev([GLib.get_user_cache_dir(), 'live-wallpaper']);
        const list = () => {
            const names = [];
            const files = Gio.File.new_for_path(folder).enumerate_children('standard::name', 0, null);
            for (let info; (info = files.next_file(null));)
                names.push(info.get_name());
            return names.sort();
        };
        const shown = () => this._controller._player?._current?.path ?? '';
        const original = `${FOLDER}/repeats.webm`;
        this._settings.set_string('current', 'repeats.webm');
        await this._until('a video with repeated frames gets a copy', () => this._controller._copies.find(original) !== original,
            undefined, 20000);
        const copy = this._controller._copies.find(original);
        await this._until('and the copy plays instead', () => shown() === copy, shown);
        await this._until('there is one renderer', () => this._rendererPids().length === 1, () => this._rendererPids());
        this._check('it moves', await this._moves(0));
        const [, out] = GLib.spawn_command_line_sync('ffprobe -v error -count_packets -select_streams v -show_entries ' +
            `stream=nb_read_packets:format=duration -of csv=p=0 ${copy}`);
        const [frames, seconds] = new TextDecoder().decode(out).trim().split(/\s+/).map(Number);
        this._check('half the frames, just as long', frames === 20 && Math.abs(seconds - 2) < 0.02, `${frames} ${seconds}`);
        await this._until('nothing is left half done', () => !this._controller._copies._process && !list().some(n => n.endsWith('.part')),
            list, 20000);

        GLib.file_set_contents(copy, 'broken');
        this._settings.set_string('current', 'a-red.mp4');
        await this._expectColor('on to another one', 'red');
        this._settings.set_string('current', 'repeats.webm');
        await this._until('a broken copy is replaced by the original', () => shown() === original, shown, 15000);
        this._check('without skipping the wallpaper', this._settings.get_string('current') === 'repeats.webm');

        const before = list();
        GLib.unlink(`${FOLDER}/a-red.mp4`);
        await this._until('copies of removed videos go away', () => list().length < before.length, list);
    }

    /** The first round makes the stills, the second one needs them. */
    async login(round) {
        this._settings = Main.extensionManager.lookup(UUID).stateObj.getSettings();
        const state = () => `${this._ourWindows().length} windows, ${this._ourWindows().map(a => a.opacity)}`;
        const isOpen = () => this._ourWindows().length === 2 && this._ourWindows().every(a => a.opacity === 255);
        const stills = () => [...this._controller._backdrop._stills.values()].filter(s => s.isLoaded).length;
        if (round === '1') {
            await this._until('the first time, the video opens', isOpen, state, 20000);
            await this._until('and stills of it are made', () => stills() === 2, stills);
            const first = this._controller._backdrop._stills.get(0).path;
            this._controller.next();
            await this._until('and of the next one', () => stills() === 2 &&
                this._controller._backdrop._stills.get(0).path !== first, stills);
            this._settings.set_int64('last-change', now() - 1000);
            return;
        }
        await this._withoutNormal('while logging in', async () => {
            await this._until('the video opens', isOpen, state);
            await sleep(600);
        });
        this._check('a change that was due has happened', this._settings.get_string('current') === 'a-red.mp4',
            this._settings.get_string('current'));
        await this._expectColor('shows the right one', 'red');
        await this._withoutNormal('when a player dies', async () => {
            GLib.spawn_command_line_sync(`kill -9 ${this._rendererPids()[0]}`);
            await sleep(700);
            this._check('the video is gone', !this._ourWindows().length, state());
            await this._screenshot('without-player');
            await this._until('and comes back', isOpen, state);
        });
        // The shell still draws while it shuts down, after the apps have gone.
        await new Promise(resolve => {
            global.connect('shutdown', () => {
                const loop = new GLib.MainLoop(null, false);
                this._withoutNormal('while logging out', async () => {
                    GLib.spawn_command_line_sync(`kill -9 ${this._rendererPids()[0]}`);
                    await sleep(800);
                    this._check('the video is gone by then', !this._ourWindows().length, state());
                }).catch(e => this._check(`no exception: ${e}`, false)).finally(() => {
                    loop.quit();
                    resolve();
                });
                loop.run();
            });
            global.context.terminate();
        });
    }

    async timer() {
        await this._expectColor('starts with the first one', 'red');
        const settings = this._settings;
        this._check('the timer starts full', now() - settings.get_int64('last-change') < 10);
        settings.set_uint('interval', 1);
        settings.set_int64('last-change', now() - 57);
        this._controller._sync();
        await sleep(1000);
        this._check('waits until the minute is up', settings.get_string('current') === 'a-red.mp4');
        await this._expectColor('changes when the minute is up', 'green');
        this._check('and starts the next minute', now() - settings.get_int64('last-change') < 8);

        settings.set_int64('last-change', now() - 1000);
        settings.set_uint('interval', 2);
        await sleep(1200);
        this._check('changing the interval starts over', settings.get_string('current') === 'b-green.webm');

        this._controller._player.update({paused: false, frozen: [0, 1], maxFps: 30});
        await sleep(500);
        await this._expectColor('a wallpaper that stands still stays visible', 'green', 0, 200);
        this._controller._player.update({paused: false, frozen: [], maxFps: 30});

        // A clip that keeps moving, so the load says whether it is paused.
        settings.set_string('current', 'd-moving.mp4');
        await sleep(2500);
        this._check('moves on both monitors', await this._moves(0) && await this._moves(1));
        const playing = await this._rendererLoad();
        const [process, window] = await this._openWindow('maximized');
        await this._until('a maximized window alone doesn\'t pause it, the second monitor still shows it',
            () => this._controller.status === 'playing');
        const covered = window.get_monitor();
        await this._until('but stands still on the covered one', () => JSON.parse(this._controller._playerState).frozen.join() === `${covered}`,
            () => this._controller._playerState);
        this._check('and still moves on the other one', await this._moves(1 - covered));
        const other = await this._openWindow('maximized');
        other[1].move_to_monitor(1 - window.get_monitor());
        await this._until('pauses when every monitor is covered', () => this._controller.status === 'hidden');
        await sleep(500);
        const paused = await this._rendererLoad();
        this._check('paused means no work', playing > 1 && paused < 1, `playing ${playing}, paused ${paused}`);

        settings.set_int64('last-change', now() - 1000);
        this._controller._sync();
        await sleep(1500);
        this._check('doesn\'t change while hidden', settings.get_string('current') === 'd-moving.mp4');
        window.minimize();
        await this._expectColor('changes as soon as the desktop is back', 'red', window.get_monitor());

        settings.set_boolean('rotate', false);
        settings.set_string('current', 'd-moving.mp4');
        await sleep(2500);
        for (const round of ['once', 'twice']) {
            window.unminimize();
            // eslint-disable-next-line no-await-in-loop
            await this._until(`covered ${round}`, () => this._controller.status === 'hidden');
            // eslint-disable-next-line no-await-in-loop
            await sleep(1000);
            window.minimize();
            // eslint-disable-next-line no-await-in-loop
            await this._until(`uncovered ${round}`, () => this._controller.status === 'playing');
            // eslint-disable-next-line no-await-in-loop
            await sleep(700);
            // eslint-disable-next-line no-await-in-loop
            this._check(`moves again after being covered ${round}`, await this._moves(window.get_monitor()));
        }
        settings.set_string('current', 'a-red.mp4');
        settings.set_boolean('rotate', true);
        await sleep(1000);

        Main.overview.show();
        await sleep(800);
        this._check('plays in the overview', this._controller.status === 'playing');
        Main.overview.hide();
        settings.set_boolean('rotate', false);
        settings.set_int64('last-change', now() - 1000);
        this._controller._sync();
        await sleep(1500);
        this._check('stays put with the timer off', settings.get_string('current') === 'a-red.mp4');
        process.force_exit();
        other[0].force_exit();
        settings.set_string('current', 'd-moving.mp4');
        await sleep(2500);
        this._check('moves on both monitors again', await this._moves(0) && await this._moves(1));
        settings.set_boolean('limit-fps', false);
        await sleep(2500);
        this._check('moves without the frame limit', await this._moves(0));

        const battery = this._controller._battery;
        const maxFps = () => JSON.parse(this._controller._playerState).maxFps;
        battery.inUse = true;
        this._controller._sync();
        this._check('slows down on battery', maxFps() === 15, maxFps());
        await sleep(1000);
        this._check('but still moves', await this._moves(0));
        settings.set_boolean('slow-on-battery', false);
        this._check('unless told not to', maxFps() === 0, maxFps());
    }

    async failures() {
        const settings = this._settings;
        const copy = (from, to) => Gio.File.new_for_path(`${GLib.getenv('CLIPS')}/${from}`)
            .copy(Gio.File.new_for_path(`${FOLDER}/${to}`), Gio.FileCopyFlags.OVERWRITE, null, null);
        await this._expectColor('skips a broken video and an audio file', 'green', 0, 20000);

        settings.set_string('current', 'e-blue.gif');
        await this._expectColor('plays a GIF', 'blue');
        await sleep(2500);
        await this._expectColor('keeps playing it', 'blue', 0, 100);
        settings.set_string('current', 'f-red.png');
        await this._expectColor('shows a picture', 'red');
        settings.set_string('current', 'g-broken.png');
        await this._expectColor('skips a broken picture', 'blue');

        for (let i = 0; i < 12; i++) {
            this._controller.next();
            // eslint-disable-next-line no-await-in-loop
            await sleep(i * 40);
        }
        settings.set_string('current', 'h-blue.mkv');
        await this._expectColor('survives impatient clicking', 'blue');
        await sleep(1800);
        await this._until('one renderer is left', () => this._rendererPids().length === 1, () => this._rendererPids());

        settings.set_string('current', 'c-green.webm');
        await this._expectColor('on to green', 'green');
        await this._until('which has its own renderer', () => this._rendererPids().length === 1, () => this._rendererPids());
        const [pid] = this._rendererPids();
        this._controller._shownAt -= 60;
        GLib.spawn_command_line_sync(`kill -9 ${pid}`);
        await this._until('a crash closes the video', () => !this._ourWindows().length);
        await this._expectColor('but a still of it stays', 'green', 0, 100);
        await this._until('then it recovers with the same one', () => this._ourWindows().length === 2 &&
            settings.get_string('current') === 'c-green.webm');
        for (let i = 0; i < 5 && settings.get_string('current') === 'c-green.webm'; i++) {
            // The first time, the blame may go to its copy.
            GLib.spawn_command_line_sync(`pkill -9 -f renderer/main.js -P ${new Gio.Credentials().get_unix_pid()}`);
            // eslint-disable-next-line no-await-in-loop
            await sleep(2500);
        }
        this._check('a file that crashes it right away is skipped',
            settings.get_string('current') === 'e-blue.gif', settings.get_string('current'));

        GLib.spawn_command_line_sync(`sh -c 'rm ${FOLDER}/*'`);
        await this._until('an empty folder turns it off', () => this._controller.status === 'empty');
        await this._expectColor('and shows the normal wallpaper', 'normal');
        copy('a-red.mp4', 'new.mp4');
        await this._expectColor('a new file starts playing by itself', 'red');
        GLib.spawn_command_line_sync(`sh -c 'rm ${FOLDER}/*; echo no > ${FOLDER}/bad.mp4'`);
        await this._until('only broken files is an error', () => this._controller.status === 'error',
            () => this._controller.status, 8000);
    }

    /** Two videos of the same plain colour. Whatever happens, no pixel should ever change. */
    async fade() {
        await this._until('it runs', () => this._ourWindows().length === 2 &&
            this._ourWindows().every(a => a.opacity === 255), undefined, 15000);
        await sleep(1000);
        const points = Main.layoutManager.monitors.map(m => [m.x + m.width * 0.4, m.y + m.height * 0.6]);
        const normal = await this._colorAt(...points[0]);
        const steady = async (label, action, ms, alsoFine = '') => {
            const seen = new Set();
            const end = Date.now() + ms;
            action();
            while (Date.now() < end) {
                for (const point of points) {
                    // eslint-disable-next-line no-await-in-loop
                    seen.add((await this._colorAt(...point)).join());
                }
                // eslint-disable-next-line no-await-in-loop
                await sleep(15);
            }
            const off = [...seen].filter(c => c !== alsoFine && c.split(',').some((v, i) => Math.abs(v - normal[i]) > 3));
            this._check(`no flash while ${label}`, !off.length, `${normal} also showed as ${off.slice(0, 6).join(' | ')}`);
        };
        const freeze = monitors => this._controller._player.update({paused: false, frozen: monitors, maxFps: 30});
        const pause = paused => this._controller._player.update({paused, frozen: [], maxFps: 30});
        await steady('playing', () => {}, 700);
        await steady('fading', () => this._controller.next(), 3000);
        await steady('fading back', () => this._controller.next(), 3000);
        await steady('switching again during a fade', () => {
            this._controller.next();
            GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 700, () => this._controller.next());
        }, 3500);
        await steady('standing still', () => freeze([0, 1]), 700);
        await steady('moving again', () => freeze([]), 700);
        await steady('paused', () => pause(true), 700);
        await steady('resumed', () => pause(false), 700);
        Main.overview.show();
        await sleep(1200);
        await steady('in the overview', () => {}, 500);
        await steady('fading in the overview', () => this._controller.next(), 3000);
        Main.overview.hide();
        await sleep(600);
        const gap = '46,46,51'; // What GNOME's theme puts between two workspaces, #2e2e33
        await steady('switching workspaces', () => {
            global.workspace_manager.append_new_workspace(true, global.get_current_time());
        }, 700, gap);
        this._check('only the current windows are left', this._ourWindows().length === 2, this._ourWindows().length);

        const misplaced = [];
        for (let i = 0; i < 4; i++) {
            /* eslint-disable no-await-in-loop */
            this._settings.set_boolean('active', false);
            await sleep(1300);
            this._settings.set_boolean('active', true);
            await this._until('fading in from the normal wallpaper', () => this._ourWindows().length === 2 &&
                this._ourWindows().every(a => a.opacity > 100 && a.opacity < 250), undefined, 8000);
            misplaced.push(...this._ourWindows().map(a => a.meta_window.get_frame_rect()).filter(f =>
                !Main.layoutManager.monitors.some(m => m.x === f.x && m.width === f.width && m.height === f.height)));
            await this._screenshotWithoutGaps(`fading-in-${i}`);
            /* eslint-enable no-await-in-loop */
        }
        this._check('every window fades in on its own monitor', !misplaced.length, misplaced.length);
    }

    /** The same picture must look the same as the normal wallpaper and as the live one. */
    async reference() {
        const scale = GLib.getenv('SCALE');
        if (scale) {
            GLib.spawn_command_line_async(`gdctl set --logical-monitor --primary --monitor Meta-0 --scale ${scale}`);
            await this._until(`the display is scaled to ${scale}`,
                () => Math.abs(global.display.get_monitor_scale(0) - Number(scale)) < 0.01,
                () => global.display.get_monitor_scale(0));
        }
        for (const kind of ['live', 'normal']) {
            this._settings.set_boolean('active', kind === 'live');
            // Otherwise this could end up comparing the normal wallpaper with itself.
            await this._until(`the ${kind} wallpaper is the one on screen`,
                () => this._ourWindows().length === (kind === 'live' ? 1 : 0) &&
                    this._ourWindows().every(a => a.opacity === 255),
                () => `opacity ${this._ourWindows().map(a => a.opacity)}`, 15000);
            if (kind === 'live')
                await this._windowsFillMonitors();
            await sleep(500);
            await this._screenshot(`${kind}-desktop`);
            Main.overview.show();
            await sleep(1200);
            await this._screenshot(`${kind}-overview`);
            Main.overview.hide();
            await sleep(600);
        }
        for (const view of ['desktop', 'overview']) {
            const [live, normal] = ['live', 'normal'].map(kind =>
                GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${kind}-${view}.png`).get_pixels());
            let different = 0;
            for (let i = 0; i < live.length; i++)
                different += Math.abs(live[i] - normal[i]) > 40;
            const percent = different / live.length * 100;
            this._check(`looks like the normal wallpaper in the ${view}`, percent < 0.3, `${percent.toFixed(2)}% differs`);
        }

        // With the video gone, the still has to look the same, or it would jump while logging in and out.
        this._settings.set_boolean('active', true);
        await this._until('there is a still', () => this._controller._backdrop._stills.get(0)?.isLoaded);
        await sleep(1000);
        await this._screenshot('with-window');
        this._controller._shownAt -= 60;
        GLib.spawn_command_line_sync(`kill -9 ${this._rendererPids()[0]}`);
        await this._until('the window is gone', () => !this._ourWindows().length, undefined, 900);
        await this._screenshot('with-still');
        const [a, b] = ['with-window', 'with-still'].map(name => {
            const picture = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${name}.png`);
            return picture.new_subpixbuf(0, 100, picture.width, picture.height - 100).read_pixel_bytes().toArray();
        });
        const difference = a.reduce((most, v, k) => Math.max(most, Math.abs(v - b[k])), 0);
        // At scales such as 1.25 both are resampled, which comes out slightly different at edges.
        const allowed = Number.isInteger(Number(scale ?? 1)) ? 2 : 24;
        this._check('the still looks the same', difference <= allowed, `up to ${difference} of 255`);
    }

    /** Busy time of the graphics chip in ns, and processor time in clock ticks, for one process. */
    _usage(pid) {
        const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
        const stat = read(`/proc/${pid}/stat`).split(') ')[1].split(' ');
        const clients = new Map();
        const files = Gio.File.new_for_path(`/proc/${pid}/fdinfo`)
            .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = files.next_file(null));) {
            let text = '';
            try {
                text = read(`/proc/${pid}/fdinfo/${info.get_name()}`);
            } catch {
                continue; // Closed in the meantime.
            }
            const id = /drm-client-id:\s+(\d+)/.exec(text)?.[1];
            if (id && text.includes('i915')) {
                const engine = name => Number(new RegExp(`drm-engine-${name}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
                clients.set(id, {render: engine('render'), video: engine('video')});
            }
        }
        const sum = key => [...clients.values()].reduce((total, c) => total + c[key], 0);
        return {cpu: Number(stat[11]) + Number(stat[12]), render: sum('render'), video: sum('video')};
    }

    /** Memory in MB: its share of the RAM, and what it keeps on the Intel graphics card. */
    _memory(pid) {
        const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
        const ram = Number(/^Pss:\s+(\d+)/m.exec(read(`/proc/${pid}/smaps_rollup`))[1]) / 1024;
        const clients = new Map();
        const files = Gio.File.new_for_path(`/proc/${pid}/fdinfo`)
            .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = files.next_file(null));) {
            try {
                const text = read(`/proc/${pid}/fdinfo/${info.get_name()}`);
                const [, id] = /drm-client-id:\s+(\d+)/.exec(text) ?? [];
                const [, size, unit] = /drm-total-system0:\s+(\d+)(?: ([KM])iB)?/.exec(text) ?? [];
                if (id && size)
                    clients.set(id, Number(size) / ({M: 1, K: 1024}[unit] ?? 1048576));
            } catch {
                // Closed in the meantime.
            }
        }
        return {ram, graphics: [...clients.values()].reduce((a, b) => a + b, 0)};
    }

    /** Prints what it costs to run. Not a test, and only meaningful with nothing else running. */
    async cost() {
        const SECONDS = 4;
        const shell = new Gio.Credentials().get_unix_pid();
        const measure = async label => {
            const pids = [shell, ...this._rendererPids()];
            const start = pids.map(p => this._usage(p));
            await sleep(SECONDS * 1000);
            const used = pids.map(p => this._usage(p)).map((end, i) => ({
                cpu: (end.cpu - start[i].cpu) / SECONDS,
                render: (end.render - start[i].render) / SECONDS / 1e7,
                video: (end.video - start[i].video) / SECONDS / 1e7,
            }));
            const none = {cpu: 0, render: 0, video: 0};
            const [a, b = none] = used;
            const f = n => n.toFixed(1).padStart(5);
            this._log.push(`     ${label.padEnd(34)} CPU ${f(a.cpu)} +${f(b.cpu)} =${f(a.cpu + b.cpu)}%   ` +
                `GPU ${f(a.render)} +${f(b.render)} =${f(a.render + b.render)}%`);
            for (const pid of pids.slice(1)) {
                const {ram, graphics} = this._memory(pid);
                this._log.push(`     ${''.padEnd(34)} renderer memory: ${ram.toFixed(0)} MB RAM, ${graphics.toFixed(0)} MB graphics`);
            }
            System.gc();
            const own = this._memory(new Gio.Credentials().get_unix_pid());
            this._log.push(`     ${''.padEnd(34)} shell memory: ${own.ram.toFixed(0)} MB RAM, ${own.graphics.toFixed(0)} MB graphics`);
        };
        this._settings.set_boolean('rotate', false);
        await this._until('it runs', () => this._ourWindows().length, undefined, 15000);
        await this._until('the copies are ready', () => !this._controller._copies?._process, undefined, 30000);
        this._log.push('     (shell + renderer, CPU as a share of one core)');
        for (const name of this._controller._names) {
            this._settings.set_string('current', name);
            // eslint-disable-next-line no-await-in-loop
            await sleep(2500);
            // eslint-disable-next-line no-await-in-loop
            await measure(name);
        }
        const battery = this._controller._battery;
        battery.inUse = true;
        this._controller._sync();
        await sleep(1000);
        await measure('same, on battery');
        battery.inUse = false;
        this._controller._sync();
        const [process] = await this._openWindow('maximized');
        await sleep(1500);
        await measure('same, with one screen covered');
        process.force_exit();
        this._settings.set_boolean('active', false);
        await sleep(2000);
        await measure('turned off');
    }

    async looks() {
        // Pictures to look at, with whatever FOLDER holds.
        await sleep(3000);
        await this._screenshot('look-desktop');
        Main.panel.statusArea.quickSettings.menu.open();
        await sleep(700);
        await this._screenshot('look-toggle');
        const indicator = Main.extensionManager.lookup(UUID).stateObj._indicator;
        indicator.quickSettingsItems[0].menu.open();
        await sleep(700);
        await this._screenshot('look-menu');
        const before = this._settings.get_string('current');
        const toggle = indicator.quickSettingsItems[0];
        toggle._next.activate(Clutter.get_current_event());
        this._check('Next Wallpaper in the menu works', this._settings.get_string('current') !== before);
        this._check('the button shows its name', this._settings.get_string('current').startsWith(toggle.subtitle), toggle.subtitle);
        Main.panel.statusArea.quickSettings.menu.close();
        Main.overview.show();
        await sleep(1200);
        await this._screenshot('look-overview');
        Main.overview.hide();
        await sleep(500);
        Main.extensionManager.lookup(UUID).stateObj.openPreferences();
        await this._until('the settings window opens', () => global.display.focus_window?.title === 'Live Wallpaper',
            () => global.display.focus_window?.title, 15000);
        await sleep(6000);
        const {x, y} = global.display.focus_window.get_frame_rect();
        const other = this._settings.get_string('current');
        await this._click(x + 237, y + 390, Clutter.BUTTON_PRIMARY); // The third thumbnail
        this._check('clicking a thumbnail shows it', this._settings.get_string('current') !== other, other);
        await sleep(2500);
        await this._screenshot('look-settings');
    }
}
