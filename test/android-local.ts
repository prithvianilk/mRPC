import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { MobilePhone, newMobilePhoneServer, PhoneError, type NotificationSummary } from "mrpc";
import { assertSmsSearch, seedSmsFixtures, smsBatchFilter } from "./android-sms-fixture.js";

const { ADB, ANDROID_SERIAL, MRPC_E2E_DIR } = process.env;
if (!ADB || !ANDROID_SERIAL || !/^emulator-\d+$/.test(ANDROID_SERIAL) || !MRPC_E2E_DIR) {
  throw new Error("Run via bun run test:e2e:android");
}
const adbCommand = (args: string[], timeout: number) => execFileSync(ADB, ["-s", ANDROID_SERIAL, ...args], {
  encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"]
});
const adb = (...args: string[]) => adbCommand(args, 25_000);
const ca = readFileSync(`${MRPC_E2E_DIR}/res/raw/e2e_ca.pem`);
let pushCount = 0;
let pushFailure: unknown;
const mockFcm = createHttpServer(async (request, response) => {
  try {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/projects/mrpc-test/messages:send");
    assert.equal(request.headers.authorization, "Bearer mock-access-token");
    assert.equal(request.headers["x-goog-user-project"], "mrpc-test-quota");
    let body = "";
    for await (const chunk of request) body += String(chunk);
    assert.deepEqual(JSON.parse(body), {
      message: { token: "mrpc-e2e-device", data: { type: "wake" }, android: { priority: "HIGH", ttl: "30s" } }
    });
    pushCount++;
    // Model the temporary background-start exemption granted by high-priority FCM.
    adb("shell", "cmd", "deviceidle", "tempwhitelist", "-d", "15000", "com.prithvianilk.mrpc");
    adb("shell", "am", "broadcast", "-n", "com.prithvianilk.mrpc/.MockWakeReceiver", "-a", "com.prithvianilk.mrpc.TEST_WAKE");
    response.writeHead(200, { "content-type": "application/json" }).end('{"name":"projects/mrpc-test/messages/test"}');
  } catch (error) {
    pushFailure = error;
    response.writeHead(500).end();
  }
});
mockFcm.listen(0, "127.0.0.1");
await once(mockFcm, "listening");
const fcmAddress = mockFcm.address();
assert.ok(fcmAddress && typeof fcmAddress === "object");
const server = newMobilePhoneServer({
  pairingLifetimeMs: 5 * 60_000,
  fcm: {
    projectId: "mrpc-test",
    quotaProject: "mrpc-test-quota",
    origin: `http://127.0.0.1:${fcmAddress.port}`,
    tokenProvider: async () => ({ accessToken: "mock-access-token", expiresAt: Date.now() + 600_000 })
  },
  tls: {
    key: readFileSync(`${MRPC_E2E_DIR}/server.key`),
    cert: readFileSync(`${MRPC_E2E_DIR}/server.pem`)
  }
});
const url = new URL(await server.getUrl());
assert.equal(url.protocol, "wss:");

// Forward the encrypted bytes unchanged so the test can simulate a dropped connection.
let latestSocket: Socket | undefined;
const proxy = createServer(socket => {
  latestSocket = socket;
  const upstream = connect(Number(url.port), url.hostname);
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  upstream.on("close", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const proxyAddress = proxy.address();
assert.ok(proxyAddress && typeof proxyAddress === "object", "Proxy must listen on a TCP port");
const port = proxyAddress.port;
console.log("Local HTTPS/WSS relay is listening.");

const layoutFile = "/data/local/tmp/mrpc-window.xml";
const uiNode = (xml: string, id: string) => xml.match(/<node\b[^>]*>/g)?.find(node =>
  node.includes(`resource-id="com.prithvianilk.mrpc:id/${id}"`) ||
  (id === "permission_allow_button" && node.includes(`.permissioncontroller:id/${id}"`)));

async function waitForControl(id: string, expectedText?: string) {
  const expires = Date.now() + 60_000;
  let snapshotFailures = 0;
  let observedControls: string[] = [];
  do {
    let xml;
    try {
      xml = adbCommand(["shell", `rm -f ${layoutFile}; timeout 20 uiautomator dump ${layoutFile} >/dev/null && cat ${layoutFile}`], 25_000);
    } catch {
      // UI Automator waits for an idle accessibility event stream before taking a snapshot.
      snapshotFailures++;
      await delay(300);
      continue;
    }
    observedControls = [...xml.matchAll(/resource-id="com\.mrpc:id\/([^" ]+)"/g)].map(([, name]) => name);
    const node = uiNode(xml, id);
    if (node && (expectedText === undefined || node.includes(`text="${expectedText}"`))) return node;
    await delay(300);
  } while (Date.now() < expires);
  // Report only component names and IDs. Input fields can contain a pairing code.
  let foreground = "unavailable";
  try {
    const activity = adbCommand(["shell", "dumpsys", "activity", "activities"], 3_000);
    foreground = activity.match(/(?:topResumedActivity|mResumedActivity)=[^\n]*?\bu\d+\s+(\S+)/)?.[1] ?? foreground;
  } catch {}
  throw new Error(`Timed out waiting for ${id} (foreground: ${foreground}; app controls: ${observedControls.join(", ") || "none"}; failed snapshots: ${snapshotFailures})`);
}

function tapNode(id: string, node: string) {
  const bounds = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  assert.ok(bounds, `No bounds for ${id}`);
  const [, left, top, right, bottom] = bounds.map(Number);
  assert.ok(right > left && bottom > top, `Control is off-screen: ${id}`);
  adb("shell", "input", "tap", String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2)));
}

async function tapControl(id: string) {
  tapNode(id, await waitForControl(id));
}

async function focusControl(id: string) {
  let node = await waitForControl(id);
  for (let attempt = 0; attempt < 3 && !node.includes(' focused="true"'); attempt++) {
    tapNode(id, node);
    node = await waitForControl(id);
  }
  assert.ok(node.includes(' focused="true"'), `Could not focus ${id}`);
}

async function fillControl(id: "relay_url" | "pairing_code", value: string) {
  await focusControl(id);
  if (id === "pairing_code") {
    // Short input batches are more reliable when Android is settling after wake.
    for (let attempt = 0; attempt < 3; attempt++) {
      for (let offset = 0; offset < value.length; offset += 6) {
        adb("shell", "input", "text", value.slice(offset, offset + 6));
      }
      const node = await waitForControl(id);
      assert.ok(node.includes(' password="true"'), "Password must be masked");
      const entered = node.match(/\btext="([^"]*)"/)?.[1];
      if (entered?.length === value.length) return;
      if (attempt === 2) break;

      await focusControl(id);
      adb("shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A");
      adb("shell", "input", "keyevent", "KEYCODE_DEL");
      await waitForControl(id, "Password");
    }
    throw new Error("The emulator did not enter the complete password.");
  }

  adb("shell", "input", "text", value);
  // The emulator may drop key events while opening the keyboard. Only append a missing suffix.
  for (let attempt = 0; attempt < 2; attempt++) {
    const node = await waitForControl(id);
    const entered = node.match(/\btext="([^"]*)"/)?.[1];
    if (entered === value) return;
    if (!entered || !value.startsWith(entered)) break;
    await focusControl(id);
    adb("shell", "input", "text", value.slice(entered.length));
  }
  await waitForControl(id, value);
}

async function rejected(auth: { type: "pair"; code: string } | { type: "resume"; credential: string }) {
  const socket = new WebSocket(url, { ca, handshakeTimeout: 10_000 });
  const closed = once(socket, "close", { signal: AbortSignal.timeout(12_000) });
  closed.catch(() => {});
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(10_000) });
    socket.send(JSON.stringify(auth));
    assert.equal((await closed)[0], 1008);
  } finally {
    socket.terminate();
  }
}

try {
  const phone = MobilePhone.new(server);
  const code = phone.getCode();
  assert.equal(phone.getState(), "pending");
  adb("reverse", "tcp:" + port, "tcp:" + port);
  adb("shell", "am", "force-stop", "com.prithvianilk.mrpc");
  adb("shell", "pm", "revoke", "com.prithvianilk.mrpc", "android.permission.READ_CONTACTS");
  adb("shell", "pm", "revoke", "com.prithvianilk.mrpc", "android.permission.READ_SMS");
  adb("shell", "cmd", "notification", "disallow_listener", "com.prithvianilk.mrpc/.PhoneNotifications");
  adb("shell", "pm", "grant", "com.prithvianilk.mrpc", "android.permission.POST_NOTIFICATIONS");
  const launch = adb("shell", "am", "start", "-W", "-n", "com.prithvianilk.mrpc/.MainActivity");
  assert.match(launch, /^Status:\s+ok\s*$/m, "Android could not launch the companion activity");
  await waitForControl("connection_status", "Disconnected");
  await waitForControl("relay_url", "Host");
  await waitForControl("pairing_code", "Password");
  console.log("Android companion is ready for pairing.");
  await fillControl("relay_url", `127.0.0.1:${port}`);
  await fillControl("pairing_code", "wrong");
  await tapControl("connect");
  const rejectedStatus = "Password rejected. Get a new password.";
  await waitForControl("connection_status", rejectedStatus);
  assert.equal(phone.getState(), "pending");
  console.log("The companion rejected the wrong code.");
  await fillControl("pairing_code", code);
  await tapControl("connect");
  await phone.waitUntilActive();
  await waitForControl("permission_allow_button");
  await assert.rejects(phone.searchContacts("Fixture"), { code: "permission_required" });
  await assert.rejects(phone.searchMessages({ desc: "Fixture" }), { code: "permission_required" });
  await tapControl("permission_allow_button");
  await tapControl("permission_allow_button");
  await waitForControl("connection_status", "Active");
  const pairedSocket = latestSocket;
  assert.ok(pairedSocket, "Companion must connect through the proxy");
  const disconnected = once(pairedSocket, "close", { signal: AbortSignal.timeout(10_000) });
  pairedSocket.destroy();
  await disconnected;
  const offlineDeadline = Date.now() + 1_500;
  while (phone.getState() === "active" && Date.now() < offlineDeadline) await delay(25);
  assert.equal(phone.getState(), "offline");
  await phone.waitUntilActive({ timeoutMs: 15_000 });
  await waitForControl("connection_status", "Active");
  const reconnectedSocket = latestSocket;
  assert.ok(reconnectedSocket, "Companion must reconnect through the proxy");
  assert.notEqual(reconnectedSocket, pairedSocket);
  console.log("The companion paired over WSS and reconnected to the same handle.");
  await rejected({ type: "pair", code });
  await rejected({ type: "resume", credential: "invalid" });
  const battery = await phone.getDeviceStatus();
  assert.ok(battery.batteryPercent >= 0 && battery.batteryPercent <= 100);
  assert.equal(typeof battery.charging, "boolean");
  await assert.rejects(phone.searchNotifications("Fixture"), { code: "permission_required" });
  assert.deepEqual(await phone.searchContacts("NoMatchingContactFixture"), []);
  adb("shell", "content", "insert", "--uri", "content://com.android.contacts/raw_contacts",
    "--bind", "account_type:n:", "--bind", "account_name:n:");
  const rows = adb("shell", "content", "query", "--uri", "content://com.android.contacts/raw_contacts",
    "--projection", "_id", "--sort", "'_id DESC'");
  const contactId = rows.match(/Row: 0 _id=(\d+)/)?.[1];
  assert.ok(contactId, "Test contact ID missing");
  adb("shell", "content", "insert", "--uri", "content://com.android.contacts/data",
    "--bind", "raw_contact_id:i:" + contactId, "--bind", "mimetype:s:vnd.android.cursor.item/name",
    "--bind", "data1:s:RemoteContactFixture");
  adb("shell", "content", "insert", "--uri", "content://com.android.contacts/data",
    "--bind", "raw_contact_id:i:" + contactId, "--bind", "mimetype:s:vnd.android.cursor.item/phone_v2",
    "--bind", "data1:s:+15550100001");
  assert.ok((await phone.searchContacts("RemoteContactFixture"))
    .some(contact => contact.name === "RemoteContactFixture" && contact.number === "+15550100001"));
  seedSmsFixtures(adb);
  await assertSmsSearch(phone);
  adb("shell", "cmd", "notification", "allow_listener", "com.prithvianilk.mrpc/.PhoneNotifications");
  adb("shell", "cmd", "notification", "post", "-t", "RemoteNotificationFixture", "remote-test", "FixtureBody");
  const deadline = Date.now() + 10_000;
  let notifications: NotificationSummary[] | undefined;
  do {
    await delay(500);
    try { notifications = await phone.searchNotifications("RemoteNotificationFixture"); }
    catch (error) { if (!(error instanceof PhoneError) || error.code !== "permission_required") throw error; }
  } while (!notifications?.length && Date.now() < deadline);
  assert.ok(notifications?.some(entry => entry.title === "RemoteNotificationFixture"), "Emulator notification missing");
  if (process.env.ANDROID_SCREENSHOT) {
    writeFileSync(process.env.ANDROID_SCREENSHOT, execFileSync(ADB, ["-s", ANDROID_SERIAL, "exec-out", "screencap", "-p"]));
  }
  adb("shell", "cmd", "notification", "disallow_listener", "com.prithvianilk.mrpc/.PhoneNotifications");
  await assert.rejects(phone.searchNotifications("RemoteNotificationFixture"), { code: "permission_required" });
  const lastUpgradeBeforeDisconnect = latestSocket;
  const userDisconnected = once(reconnectedSocket, "close", { signal: AbortSignal.timeout(40_000) });
  userDisconnected.catch(() => {});
  await tapControl("disconnect");
  await userDisconnected;
  await waitForControl("connection_status", "Disconnected");
  await delay(2_500);
  assert.equal(phone.getState(), "closed");
  assert.equal(latestSocket, lastUpgradeBeforeDisconnect, "Manual disconnect must stop automatic reconnection");
  await assert.rejects(phone.searchMessages(smsBatchFilter), { code: "closed" });
  adb("shell", "dumpsys", "battery", "unplug");
  try {
    adb("shell", "input", "keyevent", "KEYCODE_SLEEP");
    adb("shell", "dumpsys", "deviceidle", "force-idle");
    assert.equal(adb("shell", "dumpsys", "deviceidle", "get", "deep").trim(), "IDLE");
    await assert.rejects(phone.searchMessages(smsBatchFilter), { code: "closed" });
    assert.equal(latestSocket, lastUpgradeBeforeDisconnect, "Connector must stay offline during Doze");
  } finally {
    adb("shell", "dumpsys", "deviceidle", "unforce");
    adb("shell", "dumpsys", "battery", "reset");
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
    adb("shell", "wm", "dismiss-keyguard");
  }
  phone.close();
  const restarted = MobilePhone.new(server);
  await waitForControl("connection_status", "Disconnected");
  console.log("The Android companion is ready to pair again after Doze.");
  await fillControl("pairing_code", restarted.getCode());
  await tapControl("connect");
  await waitForControl("connection_status", "Active");
  await restarted.waitUntilActive();
  assert.equal((await restarted.searchMessages(smsBatchFilter)).length, 3);
  console.log("Disconnect stayed offline through forced Doze. Local wake and a fresh pairing restored SMS access.");
  adb("shell", "settings", "put", "global", "always_finish_activities", "1");
  try {
    adb("shell", "input", "keyevent", "KEYCODE_HOME");
    await delay(1500);
    assert.match(adb("shell", "dumpsys", "activity", "services", "com.prithvianilk.mrpc"), /isForeground=true/);
    latestSocket?.destroy();
    await delay(500);
    assert.equal(restarted.getState(), "offline");
    await restarted.waitUntilActive({ timeoutMs: 15_000 });
    await restarted.getDeviceStatus();
  } finally {
    adb("shell", "settings", "put", "global", "always_finish_activities", "0");
  }
  await delay(3500);
  assert.equal(restarted.getState(), "active", "The background connection must stay up without requests");
  assert.equal(pushCount, 0, "Socket repair in the live process must not need a push");
  assert.match(adb("shell", "dumpsys", "notification", "--noredact"), /mRPC · Active/);
  console.log("Pairing kept the socket and ongoing notification after closing the screen and repaired a dropped socket.");

  const pid = adb("shell", "pidof", "com.prithvianilk.mrpc").trim();
  assert.match(pid, /^\d+$/);
  // Kill the debuggable fixture process without setting Android's force-stopped flag.
  adb("shell", "run-as", "com.prithvianilk.mrpc", "kill", "-9", pid);
  const deathDeadline = Date.now() + 5000;
  while (restarted.getState() === "active" && Date.now() < deathDeadline) await delay(50);
  assert.equal(restarted.getState(), "offline");
  assert.equal(adb("shell", "pidof", "com.prithvianilk.mrpc", "||", "true").trim(), "", "Test must wake a dead process");
  const results = await Promise.all([
    restarted.searchMessages(smsBatchFilter),
    restarted.getDeviceStatus()
  ]).catch(error => { throw pushFailure ?? error; });
  assert.equal(results[0].length, 3);
  assert.equal(pushCount, 1, "Concurrent RPCs must share one wake");
  assert.ok(results[1].batteryPercent >= 0);
  await delay(3500);
  assert.equal(restarted.getState(), "active");
  assert.match(adb("shell", "dumpsys", "activity", "services", "com.prithvianilk.mrpc"), /isForeground=true/);
  assert.match(adb("shell", "dumpsys", "notification", "--noredact"), /mRPC · Active/);
  console.log("One mock FCM push recovered the killed process, served both RPCs, and restored the ongoing connection.");

  adb("shell", "am", "force-stop", "com.prithvianilk.mrpc");
  const stopDeadline = Date.now() + 5000;
  while (restarted.getState() === "active" && Date.now() < stopDeadline) await delay(50);
  assert.equal(restarted.getState(), "offline");
  assert.equal(adb("shell", "pidof", "com.prithvianilk.mrpc", "||", "true").trim(), "");
  adb("shell", "am", "start", "-W", "-n", "com.prithvianilk.mrpc/.MainActivity");
  await waitForControl("connection_status", "Active");
  await restarted.getDeviceStatus();
  assert.equal(pushCount, 1, "Reopening after force-stop must recover using the saved pairing");
  restarted.close();
  await waitForControl("connection_status", rejectedStatus);
  assert.equal(restarted.getState(), "closed");
  console.log("Android E2E passed: wrong code, valid pairing, reconnect, replay, invalid resume, battery, permission errors, contact query, SMS, notifications, revocation.");
} finally {
  latestSocket?.destroy();
  proxy.close();
  mockFcm.close();
  await server.close();
  adb("reverse", "--remove", "tcp:" + port);
}
