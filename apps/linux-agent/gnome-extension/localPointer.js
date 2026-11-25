import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const buttons = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK | Clutter.ModifierType.BUTTON4_MASK | Clutter.ModifierType.BUTTON5_MASK;
const localPriorityMs = 300;

function contains(area, {x, y}) {
    return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
}

function drivesPointer(device) {
    const type = device.get_device_type();
    return type === Clutter.InputDeviceType.POINTER_DEVICE || type === Clutter.InputDeviceType.TOUCHPAD_DEVICE;
}

function closestDesktopPoint(areas, point) {
    let closest, distance = Infinity;
    for (const area of areas) {
        const x = Math.max(area.x, Math.min(point.x, area.x + area.width - 1));
        const y = Math.max(area.y, Math.min(point.y, area.y + area.height - 1));
        const squared = (x - point.x) ** 2 + (y - point.y) ** 2;
        if (squared < distance) {
            closest = {x, y};
            distance = squared;
        }
    }
    return closest;
}

export class LocalPointer {
    constructor() {
        this.backend = global.backend;
        this.manager = this.backend.get_monitor_manager();
        this.cursor = this.backend.get_cursor_tracker();
        this.idleMonitor = this.backend.get_core_idle_monitor();
        this.seat = Clutter.get_default_backend().get_default_seat();
        this.outputs = new Set();
        this.privateMonitors = new Set();
        this.layoutSignal = 0;
        this.positionSignal = 0;
        this.returnSource = 0;
        this.lastPointerLocal = null;
        this.lastDeviceLocalPointer = false;
        this.lastLocalInput = -Infinity;
        this.returnToSaved = false;
        this.lastDesktopPosition = null;
        this.lastWarpFrom = null;
        // Keep the current input source across output creation and reconnect.
        // A device already in use will not emit last-device-changed again.
        this.deviceSignal = this.backend.connect('last-device-changed', (_backend, device) => this.deviceChanged(device));
    }

    watchOutput(monitor) {
        if (!monitor.is_virtual()) return null;
        const output = {connector: monitor.get_connector(), serial: monitor.get_serial()};
        this.outputs.add(output);
        this.updateLayout();
        if (!this.layoutSignal) {
            this.layoutSignal = this.manager.connect('monitors-changed', () => this.updateLayout());
            if (this.lastPointerLocal ?? !this.seat.list_devices().some(d => drivesPointer(d) && !d.get_device_node())) {
                this.lastPointerLocal = true;
                this.startWatchingPosition();
            }
        }
        return () => {
            if (!this.outputs.delete(output)) return;
            if (this.outputs.size) this.updateLayout();
            else this.stopWatchingLayout();
        };
    }

    deviceChanged(device) {
        const node = device?.get_device_node();
        // Mutter's internal pointer (including our warp) is absent from the
        // seat's device list. EIS devices are registered on the seat.
        if (device && !node && !this.seat.list_devices().includes(device)) return;
        this.lastDeviceLocalPointer = !!node && drivesPointer(device);
        if (this.lastDeviceLocalPointer) {
            this.lastLocalInput = GLib.get_monotonic_time();
            const reclaim = !this.lastPointerLocal;
            this.lastPointerLocal = true;
            if (this.layoutSignal) {
                this.startWatchingPosition();
                this.positionChanged(reclaim);
            }
        } else {
            if (!node) this.lastPointerLocal = false;
            // A release from EIS changes the input source without moving the
            // pointer. Let an explicit local reclaim finish after that release.
            this.stopWatchingPosition(this.returnToSaved);
        }
    }

    startWatchingPosition() {
        if (!this.positionSignal)
            this.positionSignal = this.cursor.connect('position-invalidated', () => this.positionChanged());
    }

    updateLayout() {
        const desktop = new Set(), privateOutputs = new Set();
        const watched = [...this.outputs];
        for (const monitor of this.manager.get_monitors()) {
            const connector = monitor.get_connector();
            const index = this.manager.get_monitor_for_connector(connector);
            if (index < 0) continue;
            const privateOutput = monitor.is_virtual() && watched.some(output =>
                output.connector === connector && output.serial === monitor.get_serial());
            (privateOutput ? privateOutputs : desktop).add(index);
        }
        const geometry = index => global.display.get_monitor_geometry(index);
        this.desktopAreas = [...desktop].map(geometry);
        // A mirrored logical output can still be visible on the user's screen.
        this.privateMonitors = new Set([...privateOutputs].filter(index => !desktop.has(index)));
        this.privateAreas = [...this.privateMonitors].map(geometry);
        const primary = global.display.get_primary_monitor();
        this.fallback = desktop.has(primary) ? geometry(primary) : this.desktopAreas[0];
        const [point] = this.cursor.get_pointer();
        if (this.desktopAreas.some(area => contains(area, point))) this.lastDesktopPosition = point;
    }

    positionChanged(reclaim = false) {
        const [point] = this.cursor.get_pointer();
        if (this.desktopAreas.some(area => contains(area, point))) {
            const previous = this.lastDesktopPosition;
            if (this.lastPointerLocal && previous && (point.x !== previous.x || point.y !== previous.y))
                this.lastLocalInput = GLib.get_monotonic_time();
            this.lastDesktopPosition = point;
            this.lastWarpFrom = null;
            this.cancelReturn();
            return;
        }
        if (!this.canReturn(point)) {
            this.cancelReturn();
            return;
        }
        // A locked pointer constraint can reject a warp. Wait for movement
        // before retrying the same position.
        if (!reclaim && point.x === this.lastWarpFrom?.x && point.y === this.lastWarpFrom.y) return;
        this.returnToSaved ||= reclaim;
        if (this.returnSource) return;
        // Let Mutter's device notification cancel a crossing caused by EIS.
        this.returnSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this.returnSource = 0;
            if (this.tryReturn()) {
                // The shared cursor reports motion, and Wayland clients can
                // consume button releases before Shell actor handlers see them.
                this.returnSource = GLib.timeout_add(GLib.PRIORITY_LOW, 25, () => {
                    const held = this.tryReturn();
                    if (!held) this.returnSource = 0;
                    return held;
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    tryReturn() {
        const [point, modifiers] = this.cursor.get_pointer();
        if (this.canReturn(point)) {
            if (modifiers & buttons) return GLib.SOURCE_CONTINUE;
            const saved = this.lastDesktopPosition;
            let target;
            if (!this.returnToSaved) target = closestDesktopPoint(this.desktopAreas, point);
            else if (saved && this.desktopAreas.some(area => contains(area, saved))) target = saved;
            else target = {x: this.fallback.x + this.fallback.width / 2, y: this.fallback.y + this.fallback.height / 2};
            this.lastLocalInput = GLib.get_monotonic_time();
            this.lastWarpFrom = point;
            this.seat.warp_pointer(Math.floor(target.x), Math.floor(target.y));
        }
        this.returnToSaved = false;
        return GLib.SOURCE_REMOVE;
    }

    canReturn(point) {
        return this.fallback && !Main.sessionMode.isLocked &&
            this.privateAreas.some(area => contains(area, point));
    }

    blocksRemote(monitor) {
        return this.privateMonitors.has(monitor) && this.localActive();
    }

    localActive() {
        if (GLib.get_monotonic_time() - this.lastLocalInput < localPriorityMs * 1000) return true;
        // Consecutive events from one device do not emit last-device-changed.
        // The idle monitor also covers a stationary wheel or touchpad scroll.
        if (this.lastDeviceLocalPointer) {
            const idle = this.idleMonitor.get_idletime();
            if (idle >= 0 && idle < localPriorityMs) return true;
        }
        if (!this.lastPointerLocal) return false;
        const [point, modifiers] = this.cursor.get_pointer();
        return !!(modifiers & buttons) &&
            (!this.privateMonitors.size || this.desktopAreas.some(area => contains(area, point)));
    }

    cancelReturn() {
        if (this.returnSource) GLib.source_remove(this.returnSource);
        this.returnSource = 0;
        this.returnToSaved = false;
    }

    stopWatchingPosition(keepReturn = false) {
        if (this.positionSignal) this.cursor.disconnect(this.positionSignal);
        this.positionSignal = 0;
        this.lastWarpFrom = null;
        if (!keepReturn) this.cancelReturn();
    }

    stopWatchingLayout() {
        this.stopWatchingPosition();
        if (this.layoutSignal) this.manager.disconnect(this.layoutSignal);
        this.layoutSignal = 0;
        this.privateMonitors.clear();
        this.lastDesktopPosition = null;
    }

    destroy() {
        this.stopWatchingLayout();
        this.backend.disconnect(this.deviceSignal);
        this.outputs.clear();
    }
}
