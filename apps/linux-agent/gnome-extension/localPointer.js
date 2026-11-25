import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const buttons = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK | Clutter.ModifierType.BUTTON4_MASK | Clutter.ModifierType.BUTTON5_MASK;

function contains(area, {x, y}) {
    return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
}

export class LocalPointer {
    constructor() {
        this.backend = global.backend;
        this.manager = this.backend.get_monitor_manager();
        this.cursor = this.backend.get_cursor_tracker();
        this.seat = Clutter.get_default_backend().get_default_seat();
        this.connectors = new Set();
        this.deviceSignal = 0;
        this.layoutSignal = 0;
        this.positionSignal = 0;
        this.returnSource = 0;
        this.lastDesktopPosition = null;
    }

    add(connector) {
        this.connectors.add(connector);
        this.updateLayout();
        if (this.deviceSignal) return;
        this.layoutSignal = this.manager.connect('monitors-changed', () => this.updateLayout());
        this.deviceSignal = this.backend.connect('last-device-changed', (_backend, device) => {
            const type = device?.get_device_type();
            if ((type !== Clutter.InputDeviceType.POINTER_DEVICE && type !== Clutter.InputDeviceType.TOUCHPAD_DEVICE) ||
                !device.get_device_node()) {
                this.stopWatchingPosition();
            } else if (!this.positionSignal) {
                this.positionSignal = this.cursor.connect('position-invalidated', () => this.positionChanged());
                this.positionChanged();
            }
        });
    }

    remove(connector) {
        if (!this.connectors.delete(connector)) return;
        if (this.connectors.size) this.updateLayout();
        else this.destroy();
    }

    updateLayout() {
        const desktop = new Set(), privateOutputs = new Set();
        for (const monitor of this.manager.get_monitors()) {
            const connector = monitor.get_connector();
            const index = this.manager.get_monitor_for_connector(connector);
            if (index < 0) continue;
            (this.connectors.has(connector) && monitor.is_virtual() ? privateOutputs : desktop).add(index);
        }
        const geometry = index => global.display.get_monitor_geometry(index);
        this.desktopAreas = [...desktop].map(geometry);
        // A mirrored logical output can still be visible on the user's screen.
        this.privateAreas = [...privateOutputs].filter(index => !desktop.has(index)).map(geometry);
        const primary = global.display.get_primary_monitor();
        this.fallback = desktop.has(primary) ? geometry(primary) : this.desktopAreas[0];
        const [point] = this.cursor.get_pointer();
        if (this.desktopAreas.some(area => contains(area, point))) this.lastDesktopPosition = point;
    }

    positionChanged() {
        const [point, modifiers] = this.cursor.get_pointer();
        if (this.desktopAreas.some(area => contains(area, point))) {
            this.lastDesktopPosition = point;
        } else if (!this.returnSource && this.canReturn(point, modifiers)) {
            // Mutter sends last-device-changed at default idle priority. Let an
            // incoming EIS motion update the device before treating a crossing
            // into the private output as a hardware mouse movement.
            this.returnSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                this.returnSource = 0;
                const [current, state] = this.cursor.get_pointer();
                if (this.canReturn(current, state)) {
                    const saved = this.lastDesktopPosition;
                    const {x, y} = saved && this.desktopAreas.some(area => contains(area, saved)) ? saved : {
                        x: this.fallback.x + this.fallback.width / 2,
                        y: this.fallback.y + this.fallback.height / 2,
                    };
                    this.seat.warp_pointer(Math.floor(x), Math.floor(y));
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    canReturn(point, modifiers) {
        return this.fallback && !Main.sessionMode.isLocked && !(modifiers & buttons) &&
            this.privateAreas.some(area => contains(area, point));
    }

    stopWatchingPosition() {
        if (this.positionSignal) this.cursor.disconnect(this.positionSignal);
        if (this.returnSource) GLib.source_remove(this.returnSource);
        this.positionSignal = this.returnSource = 0;
    }

    destroy() {
        this.stopWatchingPosition();
        if (this.deviceSignal) this.backend.disconnect(this.deviceSignal);
        if (this.layoutSignal) this.manager.disconnect(this.layoutSignal);
        this.deviceSignal = this.layoutSignal = 0;
        this.connectors.clear();
        this.lastDesktopPosition = null;
    }
}
