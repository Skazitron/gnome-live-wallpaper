import System from 'system';

import {advance, Mode, nameOn, rotation, screenIds} from '../src/lib/screens.js';

let failed = false;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    failed ||= !ok;
    print(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: got ${JSON.stringify(actual)}`}`);
}

const [LAPTOP, DESK, TV] = ['laptop', 'desk', 'tv'];
const names = ['a', 'b', 'c', 'd'];
const own = name => ({mode: Mode.OWN, name});
const fixed = name => ({mode: Mode.FIXED, name});

/** Moves on `times` times, and returns what the screens showed as text such as "ab bc". */
function run(current, choices, {screens = [LAPTOP, DESK], playable = names, shuffle = false, times = 4, isDue = () => true} = {}) {
    let state = {current, choices: new Map(Object.entries(choices))};
    const seen = new Map();
    const seenOn = id => seen.get(id) ?? seen.set(id, new Set()).get(id);
    const shown = [];
    for (let i = 0; i < times; i++) {
        state = advance(state, {screens, names, playable, shuffle, seenOn}, isDue);
        shown.push(screens.map(id => nameOn(id, state, playable)).join(''));
    }
    return shown.join(' ');
}

check('all follow the timer', run('a', {}), 'bb cc dd aa');
check('one always stays the same, and doesn\'t come up elsewhere', run('a', {desk: fixed('c')}), 'bc dc ac bc');
check('also while that screen is away', run('a', {tv: fixed('b')}), 'cc dd aa cc');
check('one has its own rotation', run('a', {desk: own('b')}), 'bc cd da ab');
check('which skips what others show', run('a', {desk: own('a')}), 'bc cd da ab');
check('only own rotations', run('x', {laptop: own('a'), desk: own('b')}), 'cd ab cd ab');
check('three different ones', run('a', {desk: own('b'), tv: own('c')}, {screens: [LAPTOP, DESK, TV]}).split(' ')
    .every(shown => new Set(shown).size === 3), true);
check('shuffling keeps them different', run('a', {desk: own('b')}, {shuffle: true, times: 60}).split(' ')
    .every(([a, b]) => a !== b), true);
check('two wallpapers swap', run('a', {desk: own('b')}, {playable: ['a', 'b']}), 'ba ab ba ab');
check('more screens than wallpapers', run('a', {desk: own('b'), tv: own('a')},
    {screens: [LAPTOP, DESK, TV], playable: ['a', 'b']}).length, 15);
check('a single wallpaper', run('a', {desk: own('a')}, {playable: ['a'], times: 1}), 'aa');
check('everything is fixed', run('a', {laptop: fixed('a'), desk: fixed('b')}), 'ab ab ab ab');
check('the only other wallpaper is fixed', run('a', {desk: fixed('b')}, {playable: ['a', 'b']}), 'ab ab ab ab');
check('a fixed one that is gone makes the screen follow', run('a', {desk: fixed('gone')}, {times: 2}), 'bb cc');

const missing = playable => ({playable, times: 1, isDue: name => !playable.includes(name)});
check('replaces only what is missing', run('b', {desk: own('')}, missing(names)), 'ba');
check('goes on after a broken one', run('b', {desk: own('d')}, missing(['a', 'c', 'd'])), 'cd');
check('starts with the only one, even if it\'s fixed', run('', {tv: fixed('a')}, missing(['a'])), 'aa');
check('what takes turns', rotation(new Map([[DESK, fixed('b')], [TV, own('c')]]), names), ['a', 'c', 'd']);

const screen = (connector, serial) => ({connector, vendor: 'V', product: 'P', serial});
check('a screen keeps its id on another port', screenIds([screen('DP-1', '1')]), screenIds([screen('DP-2', '1')]));
check('screens without a serial number differ', new Set(screenIds([screen('DP-1', '0'), screen('DP-2', '0')])).size, 2);

System.exit(failed ? 1 : 0);
