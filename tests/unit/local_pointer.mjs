import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../apps/linux-agent/gnome-extension/localPointer.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const types = {POINTER_DEVICE: 1, TOUCHPAD_DEVICE: 2, KEYBOARD_DEVICE: 3, TABLET_DEVICE: 4};
const heldButton = 1 << 8;
const device = (type, node = null) => ({get_device_type: () => type, get_device_node: () => node});
const mouse = device(types.POINTER_DEVICE, '/dev/input/event1');
const touchpad = device(types.TOUCHPAD_DEVICE, '/dev/input/event2');
const keyboard = device(types.KEYBOARD_DEVICE, '/dev/input/event3');
const tablet = device(types.TABLET_DEVICE, '/dev/input/event4');
const remote = device(types.POINTER_DEVICE);
const remoteKeyboard = device(types.KEYBOARD_DEVICE);
const compositor = device(types.POINTER_DEVICE);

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

function fixture({existingRemote = false, constrainWarp = false} = {}) {
    const local = {x: -200, y: 0, width: 200, height: 200};
    const secondary = {x: 0, y: 0, width: 200, height: 200};
    const virtual = {x: 200, y: 0, width: 400, height: 300};
    const connectors = new Map([['DP-1', 0], ['DP-2', 1], ['Meta-0', 2]]);
    const serials = new Map();
    let position = {x: -32.25, y: 50}, modifiers = 0, reads = 0, nextSource = 0;
    let time = 1000, lastEvent = 0;
    const cursor = {...signals(), get_pointer() { reads++; return [position, modifiers]; }};
    const monitor = name => ({
        get_connector: () => name,
        get_serial: () => serials.get(name) ?? name,
        is_virtual: () => name.startsWith('Meta-'),
    });
    const manager = {
        ...signals(),
        get_monitors: () => [...connectors.keys()].map(monitor),
        get_monitor_for_connector: name => connectors.get(name) ?? -1,
    };
    const backend = {...signals(), get_monitor_manager: () => manager, get_cursor_tracker: () => cursor,
        get_core_idle_monitor: () => ({get_idletime: () => time - lastEvent})};
    const warps = [], sources = new Map(), sessionMode = {isLocked: false};
    const devices = new Set(existingRemote ? [remote] : []);
    const seat = {
        list_devices: () => [...devices],
        warp_pointer(x, y) {
            warps.push([x, y]);
            if (!constrainWarp) position = {x, y};
        },
    };
    const Clutter = {
        InputDeviceType: types, ModifierType: {BUTTON1_MASK: heldButton},
        get_default_backend: () => ({get_default_seat: () => seat}),
    };
    const GLib = {
        PRIORITY_LOW: 300, SOURCE_REMOVE: false, SOURCE_CONTINUE: true,
        get_monotonic_time: () => time * 1000,
        idle_add(priority, handler) {
            assert.equal(priority, 300, 'return must run after Mutter updates the input device');
            sources.set(++nextSource, {handler, timer: false});
            return nextSource;
        },
        timeout_add(priority, interval, handler) {
            assert.equal(priority, 300);
            assert.ok(interval > 0);
            sources.set(++nextSource, {handler, timer: true});
            return nextSource;
        },
        source_remove(id) { assert.ok(sources.delete(id)); },
    };
    const display = {
        get_monitor_geometry: index => [local, secondary, virtual][index],
        get_primary_monitor: () => connectors.has('DP-1') ? 0 : 1,
    };
    const LocalPointer = vm.runInNewContext(source + '\nLocalPointer;',
        {Clutter, GLib, Main: {sessionMode}, global: {backend, display}});
    const pointer = new LocalPointer();
    function dispatch(timer) {
        for (const [id, source] of [...sources]) {
            if (source.timer === timer && !source.handler()) sources.delete(id);
        }
    }
    return {
        pointer, warps, cursor, sessionMode, connectors, serials,
        watch: connector => pointer.watchOutput(monitor(connector)),
        advance: ms => { time += ms; },
        resetIdle: () => { lastEvent = time; },
        reads: () => reads,
        pending: () => sources.size,
        subscriptions: () => backend.count() + manager.count() + cursor.count(),
        layoutChanged: () => manager.emit('monitors-changed'),
        deviceChanged(input) {
            if (input === remote || input === remoteKeyboard) devices.add(input);
            backend.emit('last-device-changed', input);
        },
        move(x, y, state = 0) {
            position = {x, y};
            modifiers = state;
            cursor.emit('position-invalidated');
        },
        releaseButton() { modifiers = 0; },
        positionInvalidated() { cursor.emit('position-invalidated'); },
        flush: () => dispatch(false),
        tick: () => dispatch(true),
    };
}

{
    const f = fixture({existingRemote: true});
    f.deviceChanged(mouse);
    const unwatch = f.watch('Meta-0');
    f.move(120, 70);
    f.move(250, 70);
    f.flush();
    assert.deepEqual(f.warps, [[199, 70]], 'edge is guarded at acquisition with the same local device');

    f.positionInvalidated();
    f.deviceChanged(compositor);
    f.move(290, 82);
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps.at(-1), [199, 82], 'after a warp, the same mouse continues to follow the edge');

    unwatch();
    f.watch('Meta-0');
    f.move(201, 83);
    f.flush();
    assert.deepEqual(f.warps.at(-1), [199, 83], 'recreated output keeps the active local source');
}
{
    const f = fixture({existingRemote: true});
    f.watch('Meta-0');
    f.move(245, 75);
    f.flush();
    assert.deepEqual(f.warps, [], 'an already active remote pointer can continue without a device change');
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps, [[-33, 50]], 'first known local movement recovers the saved desktop position');
}
{
    const f = fixture();
    const unwatch = f.watch('Meta-0');
    f.move(250, 60);
    f.deviceChanged(remote);
    f.flush();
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

    unwatch();
    f.watch('Meta-0');
    f.move(300, 110);
    f.flush();
    assert.equal(f.warps.length, 1, 'reopening while the remote device is active preserves remote motion');
}
{
    const f = fixture();
    f.watch('Meta-0');
    f.deviceChanged(touchpad);
    f.move(120, 70);
    f.move(250, 70, heldButton);
    f.flush();
    assert.deepEqual(f.warps, [], 'a held button retains the active drag');
    f.tick();
    assert.deepEqual(f.warps, []);
    f.releaseButton();
    f.tick();
    assert.deepEqual(f.warps, [[199, 70]], 'button release clamps to the edge even without pointer motion');
    assert.equal(f.pending(), 0);

    f.move(255, 77);
    f.sessionMode.isLocked = true;
    f.flush();
    assert.equal(f.warps.length, 1, 'screen lock cancels a queued warp');
    f.sessionMode.isLocked = false;
    f.move(252, 70);
    f.flush();
    assert.deepEqual(f.warps.at(-1), [199, 70], 'the same touchpad cannot get stuck across the private edge');
}
{
    const f = fixture();
    f.deviceChanged(remote);
    f.watch('Meta-0');
    f.move(250, 80, heldButton);
    f.deviceChanged(mouse);
    f.flush();
    assert.equal(f.pending(), 1);
    f.releaseButton();
    f.tick();
    assert.deepEqual(f.warps, [[-33, 50]], 'a stationary physical release also completes a pending handoff');

    f.move(265, 90, heldButton);
    f.flush();
    f.deviceChanged(remote);
    f.releaseButton();
    f.tick();
    assert.equal(f.warps.length, 1, 'renewed remote control cancels the pending release check');
    assert.equal(f.pending(), 0);
    f.deviceChanged(tablet);
    f.flush();
    assert.equal(f.warps.length, 1, 'a separate tablet sprite does not move the shared mouse pointer');
}
{
    const f = fixture();
    f.deviceChanged(remote);
    f.watch('Meta-0');
    f.move(245, 85, heldButton);
    f.deviceChanged(mouse);
    f.flush();
    f.releaseButton();
    f.deviceChanged(remote);
    f.tick();
    assert.deepEqual(f.warps, [[-33, 50]], 'a remote button release completes an explicit local reclaim');
    f.advance(300);
    f.move(250, 85);
    f.flush();
    assert.equal(f.warps.length, 1, 'the same remote device can resume motion after release');
}
{
    const f = fixture();
    f.deviceChanged(remote);
    f.watch('Meta-0');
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
    const unwatchFirst = f.watch('Meta-0');
    const unwatchLast = f.watch('Meta-1');
    f.connectors.delete('Meta-0');
    unwatchFirst();
    f.move(100, 80);
    f.deviceChanged(mouse);
    f.flush();
    assert.deepEqual(f.warps, [[-1, 80]], 'another private output stays guarded after release');
    f.move(120, 80);
    unwatchLast();
    f.flush();
    assert.equal(f.warps.length, 1, 'the last release cancels a queued return');
    assert.equal(f.subscriptions(), 1, 'only the input-source observer stays armed for reconnect');
    f.pointer.destroy();
    assert.equal(f.subscriptions(), 0);
}
{
    const f = fixture({constrainWarp: true});
    f.deviceChanged(mouse);
    f.watch('Meta-0');
    f.move(250, 80);
    f.flush();
    f.positionInvalidated();
    f.deviceChanged(compositor);
    f.flush();
    assert.equal(f.warps.length, 1, 'a constrained warp does not keep retrying its own synthetic event');
}
{
    const f = fixture();
    f.deviceChanged(mouse);
    const unwatchFirst = f.watch('Meta-0');
    const unwatchSecond = f.watch('Meta-0');
    unwatchFirst();
    unwatchFirst();
    f.move(240, 60);
    f.flush();
    assert.deepEqual(f.warps, [[199, 60]], 'releasing one registration keeps the other watch');
    f.serials.set('Meta-0', 'replacement');
    f.layoutChanged();
    f.move(260, 70);
    f.flush();
    assert.equal(f.warps.length, 1, 'a foreign output reusing the connector stays accessible');
    unwatchSecond();
}
{
    const f = fixture({existingRemote: true});
    f.watch('Meta-0');
    assert.equal(f.pointer.localActive(true), false, 'opening a session does not delay remote-only input');
    f.deviceChanged(remote);
    f.resetIdle();
    assert.equal(f.pointer.localActive(true), false, 'remote input does not reserve the desktop');
    f.move(275, 80);
    f.deviceChanged(mouse);
    assert.equal(f.pointer.localActive(), true, 'local movement reserves the cursor before it is back on the desktop');
    f.flush();
    assert.deepEqual(f.warps, [[-33, 50]]);
    for (let i = 0; i < 10; i++) {
        f.advance(100);
        f.move(50 + i, 65);
        f.resetIdle();
        assert.equal(f.pointer.localActive(), true, 'continued input on the same local device keeps priority');
    }
    f.advance(300);
    assert.equal(f.pointer.localActive(), false, 'remote motion resumes after the short idle period');
    assert.equal(f.pointer.localActive(true), true, 'focus still yields during a short pause');
    f.resetIdle();
    assert.equal(f.pointer.localActive(), true, 'stationary activity on the local pointer device also reserves the cursor');
    f.move(59, 65, heldButton);
    f.deviceChanged(keyboard);
    f.advance(1000);
    assert.equal(f.pointer.localActive(true), true, 'a stationary local drag retains priority during keyboard use');
    f.releaseButton();
    assert.equal(f.pointer.localActive(true), false);
}
{
    const f = fixture();
    f.deviceChanged(keyboard);
    assert.equal(f.pointer.localActive(), true, 'physical keyboard activity shields the pointer on the original desktop');
    f.advance(900);
    f.resetIdle();
    assert.equal(f.pointer.localActive(true), true);
    f.deviceChanged(remoteKeyboard);
    f.advance(200);
    assert.equal(f.pointer.localActive(true), true, 'releasing a virtual key does not end local priority');
    f.advance(800);
    f.resetIdle();
    assert.equal(f.pointer.localActive(true), false, 'virtual input does not extend local priority');
}
console.log('PASS: pointer handoff, edge clamp, local priority, remote motion, button release and teardown');
