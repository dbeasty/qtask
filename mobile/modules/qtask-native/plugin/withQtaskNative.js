// Config plugin for the qtask-native module: the Info.plist entries offline sync needs.
//
// Bluetooth: devices never pair at the OS level (the tunnel in src/sync/ble does its own
// authentication), so this usage string is the only prompt a user sees for it. It is shown
// when Bluetooth sync is first turned on, not at launch: the radio's managers are created
// on the first command.
//
// Background modes: iOS keeps a connected Bluetooth link alive for a short while after the
// app leaves the screen, so a sync in progress can finish. Sync is not designed to run in the
// background beyond that.
const { withInfoPlist } = require('expo/config-plugins');

module.exports = function withQtaskNative(config) {
  return withInfoPlist(config, (cfg) => {
    const p = cfg.modResults;
    p.NSBluetoothAlwaysUsageDescription =
      p.NSBluetoothAlwaysUsageDescription ??
      'QTask uses Bluetooth to sync tasks with your other devices and people nearby when there is no internet.';
    const modes = new Set(p.UIBackgroundModes ?? []);
    modes.add('bluetooth-central');
    modes.add('bluetooth-peripheral');
    p.UIBackgroundModes = [...modes];
    return cfg;
  });
};
