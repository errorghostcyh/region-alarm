const { withEntitlementsPlist } = require('expo/config-plugins');

/**
 * This MVP schedules notifications locally on the device and does not use APNs.
 * Expo Notifications enables the APNs entitlement by default, but free Apple
 * Personal Teams cannot provision it. Remove only that remote-push entitlement;
 * local sound, vibration, alerts, TaskManager, and background location remain.
 */
module.exports = function withLocalNotificationsOnly(config) {
  return withEntitlementsPlist(config, (configWithEntitlements) => {
    delete configWithEntitlements.modResults['aps-environment'];
    return configWithEntitlements;
  });
};
