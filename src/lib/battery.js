// Tells whether the computer runs on battery power.
import Gio from 'gi://Gio';

const NAME = 'org.freedesktop.UPower';

export class Battery {
    constructor(onChanged) {
        this.inUse = false;
        this._cancellable = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            NAME, '/org/freedesktop/UPower', NAME, this._cancellable, (_source, result) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch {
                    return; // No UPower, or destroyed in the meantime.
                }
                const update = () => {
                    const inUse = this._proxy.get_cached_property('OnBattery')?.unpack() ?? false;
                    if (inUse !== this.inUse) {
                        this.inUse = inUse;
                        onChanged();
                    }
                };
                this._proxy.connectObject('g-properties-changed', update, this);
                update();
            });
    }

    destroy() {
        this._cancellable.cancel();
        this._proxy?.disconnectObject(this);
        this._proxy = null;
    }
}
