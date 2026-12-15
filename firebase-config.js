// Firebase web config. These values are not secret: every Firebase website ships them to the browser.
// Access is protected by the Firestore rules (firestore.rules), not by hiding this file.
// While RH_FIREBASE is null the site runs exactly as before: no sign-in button, progress stays on this device.
self.RH_FIREBASE = {
  apiKey: 'AIzaSyDBQLpLyPH4C76P_Ljo3UnU12vERGm7bmE',
  authDomain: 'daring-anagram-466015-t4.firebaseapp.com',
  projectId: 'daring-anagram-466015-t4',
  storageBucket: 'daring-anagram-466015-t4.firebasestorage.app',
  messagingSenderId: '291495870890',
  appId: '1:291495870890:web:0cb86c9b6c515487076bd3'
};
// Web Push certificate (public VAPID key) from Firebase → Project settings → Cloud Messaging.
// While it is null, reminders are hidden.
self.RH_VAPID = null; // key: BCS1xy7jA9FCn7YykyHdxOwIJbBOgGKX-tQv-daVK7PVWQYe_ohnGlHj3XqTD-2z5b3iE1dots8w3i4O1lI1ZWE (turn on once api/remind.js has its Vercel env vars)
