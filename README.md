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

Enter the URL in **Host** and the six-digit code from `mobilePhone.getCode()` in **Password**, then tap **Connect**. `await server.getUrl()` returns the listener's address. Use the public WSS URL for a physical phone when the listener binds to loopback or a wildcard address, or when a proxy supplies the public endpoint. A bare host uses WSS and defaults to `/phone`. The first successful redemption consumes the code. Android asks for any missing contacts and SMS permissions after pairing. Notification access is enabled separately in Android Settings. The companion saves its reconnect credential with Android Keystore encryption. Call `mobilePhone.getState()` for the current connection state and `mobilePhone.close()` to revoke its pairing. Restarting the relay clears all pairings.

`searchMessages({ title, desc })` returns up to 20 newest matching SMS as `{ address, body, timestamp }`. For SMS, `title` means sender address or sender ID and `desc` means message body. Supply either filter or both. When both are supplied, both must match. Filters use case-insensitive contains matching for ASCII and treat `%` and `_` literally. The response includes the full stored body. Search requires SMS access, which depends on the Android version, device, and installer policy. SDK 36.1 also documents a privileged permission for querying OTP-bearing SMS where that restriction applies. Update the relay library and APK together for the new search request format. [Android SMS permissions](https://developer.android.com/reference/android/Manifest.permission#READ_SMS) · [Android OTP permission](https://developer.android.com/reference/android/Manifest.permission#RECEIVE_SENSITIVE_NOTIFICATIONS)

`searchContacts` searches names and numbers. `searchNotifications` searches active notification titles, text, and package names. Both default to 20 results and accept a limit up to 50. Each capability requires its Android permission or notification access.

## Android

With JDK 17, Gradle 8.14.3, and Android SDK Platform 35 installed, run `gradle -p android :app:assembleDebug`. The development APK is at `android/app/build/outputs/apk/debug/app-debug.apk`. The companion requires Android 8.1 or later. Release builds require WSS.

The Android pairing screen uses Instrument Serif, Inter, and the supplied [Superdesign landscape clip](https://designerstephen.github.io/public-assets/videos/serene-art-hero.mp4). The clip is bundled for offline playback and pauses when the app leaves the foreground. When system animations are disabled, the screen shows a still frame.

## Tests

Run `bun run test` for the relay tests or `bun run test:e2e:android` for the full run. The end-to-end runner builds the library and a test-only APK, boots an isolated headless Android emulator, starts a local TLS relay, and tests pairing and search over WSS. It seeds test messages using documented or observed HDFC Bank, American Express, and Amazon account sender IDs and publicly reported wording. The American Express fixture combines its documented Canadian mobile wallet short code with wording reported separately in the UK. All codes and transaction details are test data. The runner checks the full returned bodies, disconnects, forces Doze, wakes the emulator locally, and pairs again. It tears down the test emulator and relay afterward and exits nonzero on failure.

In addition to the build tools above, the runner needs OpenSSL, Android Emulator, platform-tools, Android SDK command-line tools, and the Android 35 Google APIs system image for the host CPU. Set `ANDROID_HOME` to the SDK location and `GRADLE` to the Gradle executable if they aren't discovered automatically.

In CI, use a runner with Android emulator acceleration available (KVM on Linux), install the prerequisites, then run `bun install --frozen-lockfile` and `bun run test:e2e:android`. The job supplies its own emulator, relay, TLS material, and SMS fixtures. No phone or external service account is needed.

The test starts the companion activity, drives the Host and masked Password form by Android resource IDs, and checks that contacts and SMS work after the standard Android permission prompts. UI timeouts report the foreground activity and visible app control IDs without printing field contents.

Set `ANDROID_VIDEO=artifacts/android-e2e.mp4` on the test command to record the emulator screen. The runner attempts to save the silent MP4 before teardown even if an assertion fails. Android caps a recording at three minutes. Configure the CI artifact upload to run on both success and failure.

## Background connection and recovery

Pairing starts an Android foreground service by default. Allow mRPC
notifications to pair. The ongoing notification shows the connection status
and offers **Disconnect**, which ends the session, clears the saved pairing,
and cancels retries. The app keeps its socket open when you leave the screen.

The socket sends a keepalive every 60 seconds. After a connection loss, retries
back off from two seconds to five minutes. With no default network, the
companion waits for Android to report connectivity. It takes no app-managed
wake lock and does not poll phone data. Proxies must allow idle connections
longer than the keepalive interval.

If the relay has Firebase enabled and Android kills the app, a subsequent
request to the offline phone can send a high-priority FCM wake. Concurrent
requests share that push and wait up to 30 seconds for authenticated WSS
reconnection. If Android permits the foreground-service start, the companion
restores the ongoing notification and connection. Requests already in flight
when a socket drops fail and are never automatically replayed.

**Delivery is best effort.** Doze, loss of network, notification settings, OEM
restrictions, and FCM priority downgrades can delay or block recovery. Android
can deny a foreground service started from the background. After Settings
**Force stop**, reopen mRPC manually. A saved pairing can reconnect when the
app opens if the relay still recognizes it. There is no automatic boot
startup. The [Android foreground-service rules](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)
and [Doze guidance](https://developer.android.com/training/monitoring-device-state/doze-standby)
describe these restrictions. The [specialUse foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types#special-use)
needs review for Google Play distribution.

## Firebase recovery setup

For live delivery, register Android package `com.prithvianilk.mrpc` in your Firebase project,
put its configuration at `android/app/google-services.json`, and build with
`gradle -p android :app:assembleFirebaseDebug`. The APK is under
`android/app/build/outputs/apk/firebase/debug/`. Enable the FCM HTTP v1 API and
give the relay a Google OAuth access-token provider authorized to send FCM
messages in this project.

```ts
import { createGoogleMetadataTokenProvider, newMobilePhoneServer } from "mrpc";

const server = newMobilePhoneServer({
  fcm: {
    projectId: "your-firebase-project-id",
    tokenProvider: createGoogleMetadataTokenProvider(),
    onWakeFailure: ({ kind }) => console.warn("FCM wake failed", kind)
  }
});
await server.getUrl();
```

The example uses the service account attached to a Compute Engine VM through
the metadata server. It uses Node's built-in fetch and does not discover local
ADC or load any credential files. Use a dedicated sender authorized for
`cloudmessaging.messages.create` on the target Firebase project and configure
the VM with an OAuth scope accepted by FCM. Keep optional quota-project
authorization limited to deployments that need it.

For local federation or another renewable identity, pass your own
`tokenProvider(signal)` that honors the abort signal and returns
`{ accessToken, expiresAt }`, with expiry in Unix milliseconds. Adapters can
use an official Google auth library when it is available in the host project.
Keep credentials outside the repo and do not log provider errors verbatim.
The relay acquires a token before it starts listening, caches it in memory,
and shares one renewal across concurrent sends. Renewal occurs on demand
before expiry, with a buffer of up to one minute. A 401 invalidates the cached
token for a future wake without replaying the current push. A configured
relay without a usable identity fails startup. Plain WSS still works when FCM
is omitted. `sendWake` remains available for a custom transport or test fixture.

Firebase receives the target registration token and a generic wake message.
Commands and results travel through WSS. The Android reconnect credential is
stored using Android Keystore encryption. The relay holds pairings in memory,
so restarting it requires a new pairing. If token rotation leaves the phone
unreachable, reopen the companion to register the new token.

Run `bun run test:e2e:android` to test with the loopback FCM HTTP v1 mock.
The test uses a permission-protected receiver in the emulator APK and injects
Android's temporary background-start allowance. It verifies the SDK's push
request, a background wake after process death, the access notification,
authenticated reconnection, SMS results, an ongoing foreground connection, and
manual recovery after force-stop. Production FCM delivery, Doze behavior and
battery consumption require a real device and Firebase project.
