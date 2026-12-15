// Firebase web config. These values are not secret: every Firebase website ships them to the browser.
// Access is protected by the Firestore rules (firestore.rules), not by hiding this file.
// While RH_FIREBASE is null the site runs exactly as before: no sign-in button, progress stays on this device.
self.RH_FIREBASE = null;
// Web Push certificate (public VAPID key) from Firebase → Project settings → Cloud Messaging.
// While it is null, reminders are hidden.
self.RH_VAPID = null;
