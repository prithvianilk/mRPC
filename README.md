# mRPC - mobile RPC

An RPC spec for accessing a mobile device remotely from a server.

This repository includes a Node.js SDK and an Android companion for reading data from a paired phone. One relay can serve multiple phones. The host application controls who receives each pairing code and who can use each resulting handle.

## TypeScript SDK

Use Bun 1.5.0 to run `bun install --frozen-lockfile` and `bun run build`. The SDK starts the relay and you create one handle per phone.

```ts
import { MobilePhone, newMobilePhoneServer } from "mrpc";

const server = newMobilePhoneServer();
const mobilePhone = MobilePhone.new(server);

const host = await server.getUrl();
const password = mobilePhone.getCode();
// Share host and password privately with the intended user.
await mobilePhone.waitUntilActive({ timeoutMs: 120_000 });
const messages = await mobilePhone.searchMessages({ title: "HDFC", desc: "OTP" });
```

By default the server listens on loopback on an available port. For a real phone, point a TLS-terminating proxy at that listener or configure the SDK with `newMobilePhoneServer({ host: "0.0.0.0", port: 8443, tls: { key, cert } })`. Give the phone the reachable WSS URL whose hostname matches the certificate. Call `await server.close()` to shut down the relay and all its sessions. Existing HTTPS hosts can still use `createPhoneServer()` with their own upgrade handler.

Enter the URL in **Host** and the six-digit code from `mobilePhone.getCode()` in **Password**, then tap **Connect**. `await server.getUrl()` returns the listener's address. Use the public WSS URL for a physical phone when the listener binds to loopback or a wildcard address, or when a proxy supplies the public endpoint. A bare host uses WSS and defaults to `/phone`. The first successful redemption consumes the code. Android asks for any missing contacts and SMS permissions after pairing. Notification access is enabled separately in Android Settings. The companion retains its reconnect credential while the activity is running. Call `mobilePhone.getState()` for the current connection state and `mobilePhone.close()` to revoke its pairing. Restarting the relay clears all pairings. Closing the Android activity requires a new pairing.

`searchMessages({ title, desc })` returns up to 20 newest matching SMS as `{ address, body, timestamp }`. For SMS, `title` means sender address or sender ID and `desc` means message body. Supply either filter or both. When both are supplied, both must match. Filters use case-insensitive contains matching for ASCII and treat `%` and `_` literally. The response includes the full stored body. Search requires SMS access, which depends on the Android version, device, and installer policy. SDK 36.1 also documents a privileged permission for querying OTP-bearing SMS where that restriction applies. Update the relay library and APK together for the new search request format. [Android SMS permissions](https://developer.android.com/reference/android/Manifest.permission#READ_SMS) · [Android OTP permission](https://developer.android.com/reference/android/Manifest.permission#RECEIVE_SENSITIVE_NOTIFICATIONS)

`searchContacts` searches names and numbers. `searchNotifications` searches active notification titles, text, and package names. Both default to 20 results and accept a limit up to 50. Each capability requires its Android permission or notification access.

## Android

With JDK 17, Gradle 8.14.3, and Android SDK Platform 35 installed, run `gradle -p android :app:assembleDebug`. The development APK is at `android/app/build/outputs/apk/debug/app-debug.apk`. The companion requires Android 8.1 or later and runs while its activity remains alive. Release builds require WSS.

The Android pairing screen uses Instrument Serif, Inter, and the supplied [Superdesign landscape clip](https://designerstephen.github.io/public-assets/videos/serene-art-hero.mp4). The clip is bundled for offline playback and pauses when the app leaves the foreground. When system animations are disabled, the screen shows a still frame.

## Tests

Run `bun run test` for the relay tests or `bun run test:e2e:android` for the full run. The end-to-end runner builds the library and a test-only APK, boots an isolated headless Android emulator, starts a local TLS relay, and tests pairing and search over WSS. It seeds test messages using documented or observed HDFC Bank, American Express, and Amazon account sender IDs and publicly reported wording. The American Express fixture combines its documented Canadian mobile wallet short code with wording reported separately in the UK. All codes and transaction details are test data. The runner checks the full returned bodies, disconnects, forces Doze, wakes the emulator locally, and pairs again. It tears down the test emulator and relay afterward and exits nonzero on failure.

In addition to the build tools above, the runner needs OpenSSL, Android Emulator, platform-tools, Android SDK command-line tools, and the Android 35 Google APIs system image for the host CPU. Set `ANDROID_HOME` to the SDK location and `GRADLE` to the Gradle executable if they aren't discovered automatically.

In CI, use a runner with Android emulator acceleration available (KVM on Linux), install the prerequisites, then run `bun install --frozen-lockfile` and `bun run test:e2e:android`. The job supplies its own emulator, relay, TLS material, and SMS fixtures. No phone or external service account is needed.

The test starts the companion activity, drives the Host and masked Password form by Android resource IDs, and checks that contacts and SMS work after the standard Android permission prompts. UI timeouts report the foreground activity and visible app control IDs without printing field contents.

Set `ANDROID_VIDEO=artifacts/android-e2e.mp4` on the test command to record the emulator screen. The runner attempts to save the silent MP4 before teardown even if an assertion fails. Android caps a recording at three minutes. Configure the CI artifact upload to run on both success and failure.

## Idle and wake

The companion currently connects when the user pairs it. **Disconnect** closes its socket and stops reconnect attempts. A connected companion still sends WebSocket keepalives. The current app has no remote wake channel.

For on-demand wake, keep the app socket closed while idle. The relay can enqueue one search with a short expiry and use Firebase Cloud Messaging to prompt the user to reconnect. If the user opens the prompt, the companion authenticates over WSS, completes the pending search, then disconnects. The push needs only an opaque request ID. Search terms, pairing credentials, and SMS data stay on the authenticated connection. To survive ordinary process death, the companion would need to store its reconnect credential securely on the device. Relay state can still stay in memory for v0.

The unattended variant would require testing live push delivery and bounded background work during Doze. Android push depends on network connectivity, device state, and Google Play Services. Force-stop prevents normal background activation until the user reopens the app. The battery target is zero connector polling, keepalives, and wake locks while idle. Measuring actual battery drain requires a physical device. [Android Doze](https://developer.android.com/training/monitoring-device-state/doze-standby) · [Android stopped state](https://developer.android.com/about/versions/15/behavior-changes-all#stopped-state) · [FCM Android priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)
