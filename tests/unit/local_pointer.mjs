import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../apps/linux-agent/gnome-extension/localPointer.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const types = {POINTER_DEVICE: 1, TOUCHPAD_DEVICE: 2, KEYBOARD_DEVICE: 3};
const heldButton = 1 << 8;
const device = (type, node = null) => ({get_device_type: () => type, get_device_node: () => node});
const mouse = device(types.POINTER_DEVICE, '/dev/input/event1');
const touchpad = device(types.TOUCHPAD_DEVICE, '/dev/input/event2');
const keyboard = device(types.KEYBOARD_DEVICE, '/dev/input/event3');
const remote = device(types.POINTER_DEVICE);

function signals() {
    const listeners = new Map();
    let id = 0;
    return {
        connect(name, handler) { listeners.set(++id, {name, handler}); return id; },
        disconnect(id) { assert.ok(listeners.delete(id)); },
        emit(name, ...args) {
            for (const entry of listeners.values()) if (entry.name === name) entry.handler(this, ...args);
        },
        count: () => listeners.size,
    };
}

function fixture() {
    const local = {x: -200, y: 0, width: 200, height: 200};
    const secondary = {x: 0, y: 0, width: 200, height: 200};
    const virtual = {x: 200, y: 0, width: 400, height: 300};
    const connectors = new Map([['DP-1', 0], ['DP-2', 1], ['Meta-0', 2]]);
    let position = {x: -32.25, y: 50}, modifiers = 0, reads = 0, nextSource = 0;
    const cursor = {...signals(), get_pointer() { reads++; return [position, modifiers]; }};
    const manager = {
        ...signals(),
        get_monitors: () => [...connectors.keys()].map(name =>
            ({get_connector: () => name, is_virtual: () => name.startsWith('Meta-')})),
        get_monitor_for_connector: name => connectors.get(name) ?? -1,
    };
    const backend = {...signals(), get_monitor_manager: () => manager, get_cursor_tracker: () => cursor};
    const warps = [], pending = new Map(), sessionMode = {isLocked: false};
    const seat = {warp_pointer(x, y) { warps.push([x, y]); position = {x, y}; }};
    const Clutter = {
        InputDeviceType: types, ModifierType: {BUTTON1_MASK: heldButton},
        get_default_backend: () => ({get_default_seat: () => seat}),
    };
    const GLib = {
        PRIORITY_LOW: 300, SOURCE_REMOVE: false,
        idle_add(priority, handler) {
            assert.equal(priority, 300, 'return must run after Mutter updates the input device');
            pending.set(++nextSource, handler);
            return nextSource;
        },
        source_remove(id) { assert.ok(pending.delete(id)); },
    };
    const display = {
        get_monitor_geometry: index => [local, secondary, virtual][index],
        get_primary_monitor: () => connectors.has('DP-1') ? 0 : 1,
    };
    const LocalPointer = vm.runInNewContext(source + '\nLocalPointer;',
        {Clutter, GLib, Main: {sessionMode}, global: {backend, display}});
    const pointer = new LocalPointer();
    return {
        pointer, warps, cursor, sessionMode, connectors,
        reads: () => reads,
        subscriptions: () => backend.count() + manager.count() + cursor.count(),
        layoutChanged: () => manager.emit('monitors-changed'),
        deviceChanged: input => backend.emit('last-device-changed', input),
        move(x, y, state = 0) {
            position = {x, y};
            modifiers = state;
            cursor.emit('position-invalidated');
        },
        flush() {
            for (const [id, handler] of pending) {
                pending.delete(id);
                assert.equal(handler(), GLib.SOURCE_REMOVE);
            }
        },
    };
}

{
    const f = fixture();
    f.pointer.add('Meta-0');
    f.deviceChanged(remote);
    const before = f.reads();
    f.move(250, 60);
    f.move(290, 60);
    f.flush();
    assert.equal(f.reads(), before, 'continuous remote motion has no position callback');
    assert.deepEqual(f.warps, []);

    f.move(295, 65);
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps, [[-33, 50]], 'physical movement brings the pointer back without disconnecting');

    f.move(350, 100);
    f.deviceChanged(remote);
    f.flush();
    assert.equal(f.warps.length, 1, 'a remote move arriving next cancels the pending return');
    f.deviceChanged(keyboard);
    f.flush();
    assert.equal(f.warps.length, 1, 'keyboard activity leaves pointer focus alone');
}
{
    const f = fixture();
    f.pointer.add('Meta-0');
    f.deviceChanged(touchpad);
    f.move(120, 70);
    f.move(250, 70, heldButton);
    f.flush();
    assert.deepEqual(f.warps, [], 'a held button retains the active drag');
    f.sessionMode.isLocked = true;
    f.move(251, 70);
    f.flush();
    assert.deepEqual(f.warps, [], 'screen lock retains control of the pointer');
    f.sessionMode.isLocked = false;
    f.move(252, 70);
    f.flush();
    assert.deepEqual(f.warps, [[120, 70]], 'the same touchpad cannot get stuck across the private edge');
}
{
    const f = fixture();
    f.pointer.add('Meta-0');
    f.connectors.delete('DP-1');
    f.layoutChanged();
    f.move(250, 80);
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps, [[100, 100]], 'an unplugged saved monitor falls back to the remaining desktop');

    f.connectors.set('DP-3', 2);
    f.layoutChanged();
    f.move(260, 80);
    f.flush();
    assert.equal(f.warps.length, 1, 'a mirrored display is visible to the local user');
}
{
    const f = fixture();
    f.connectors.set('Meta-1', 1);
    f.connectors.delete('DP-2');
    f.pointer.add('Meta-0');
    f.pointer.add('Meta-1');
    f.pointer.remove('Meta-0');
    f.move(100, 80);
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps, [[-33, 50]], 'another private output stays guarded after release');
    f.move(120, 80);
    f.pointer.remove('Meta-1');
    f.flush();
    assert.equal(f.warps.length, 1, 'the last release cancels a queued return');
    assert.equal(f.subscriptions(), 0);
}
console.log('PASS: hardware pointer handoff, remote motion, drag and lock, monitor changes and release');
