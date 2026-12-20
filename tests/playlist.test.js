import GLib from 'gi://GLib';
import System from 'system';

import {listWallpapers, pickNext, secondsUntilDue} from '../src/lib/playlist.js';

let failed = false;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    failed ||= !ok;
    print(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: got ${JSON.stringify(actual)}`}`);
}

const names = ['a', 'b', 'c', 'd'];
check('goes to the next one', pickNext(names, 'b', false, new Set()), 'c');
check('wraps around', pickNext(names, 'd', false, new Set()), 'a');
check('starts at the top if the current one is gone', pickNext(names, 'x', false, new Set()), 'a');
check('has nothing to pick with one file', pickNext(['a'], 'a', false, new Set()), null);
check('has nothing to pick with no files', pickNext([], 'a', true, new Set()), null);

const seen = new Set();
const order = ['a'];
for (let i = 0; i < 40; i++)
    order.push(pickNext(names, order.at(-1), true, seen));
check('shuffling shows all before repeating', new Set(order.slice(0, 4)).size, 4);
check('shuffling never repeats back to back', order.some((n, i) => n === order[i - 1]), false);

check('counts down', secondsUntilDue(1000, 10, 1060), 540);
check('is due when time is up', secondsUntilDue(1000, 1, 1060), 0);
check('is overdue after a long sleep', secondsUntilDue(1000, 1, 5000) < 0, true);
check('survives a clock that went back', secondsUntilDue(5000, 1, 1000), 60);

const folder = GLib.dir_make_tmp('playlist-XXXXXX');
const files = ['clip 10.mp4', 'clip 2.webm', 'loop.gif', 'photo.jpg', 'notes.txt', '.hidden.mp4'];
files.forEach(f => GLib.file_set_contents(`${folder}/${f}`, 'x'));
GLib.mkdir_with_parents(`${folder}/folder.mp4`, 0o755);
check('lists only videos and pictures, in natural order', listWallpapers(folder),
    ['clip 2.webm', 'clip 10.mp4', 'loop.gif', 'photo.jpg']);
check('a missing folder is empty', listWallpapers(`${folder}/missing`), []);
files.forEach(f => GLib.unlink(`${folder}/${f}`));
GLib.rmdir(`${folder}/folder.mp4`);
GLib.rmdir(folder);

System.exit(failed ? 1 : 0);
