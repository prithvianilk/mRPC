import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import WebSocket from "ws";
import { createPhoneServer } from "../dist/index.js";

const smsFixture = { address: "+15550100001", body: "Test%_ " + "long ".repeat(250) + "message", timestamp: 1 };

async function fixture(t, options) {
  const relay = createPhoneServer(options);
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    if (!relay.handleUpgrade(request, socket, head)) socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { relay.close(); server.close(); });
  return { ...relay, url: "ws://127.0.0.1:" + server.address().port + "/phone" };
}

async function connect(url, auth, batteryPercent = 73) {
  const socket = new WebSocket(url);
  const result = Promise.race([
    once(socket, "message").then(([raw]) => JSON.parse(raw)),
    once(socket, "close").then(([code]) => ({ closed: code }))
  ]);
  await once(socket, "open");
  socket.send(JSON.stringify(auth));
  const ready = await result;
  if (!ready.closed) {
    socket.on("message", raw => {
      const request = JSON.parse(raw);
      const values = {
        "device.status": { batteryPercent, charging: true },
        "contacts.search": [{ name: "Test Contact", number: "+15550100001" }],
        "messages.search": [smsFixture],
        "notifications.search": [{ app: "example", title: "Test", text: "Fixture", timestamp: 1 }]
      };
      socket.send(JSON.stringify({ type: "result", id: request.id, ok: true, value: values[request.operation] }));
    });
  }
  return { socket, ready };
}

test("rejects invalid auth, consumes codes once, and isolates phone handles", async t => {
  const { MobilePhone, url } = await fixture(t);
  const first = MobilePhone.new();
  const second = MobilePhone.new();
  assert.equal(first.phone.state, "pending");
  await assert.rejects(first.phone.getDeviceStatus(), { code: "offline" });
  assert.deepEqual((await connect(url, { type: "pair", code: "wrong" })).ready, { closed: 1008 });
  assert.deepEqual((await connect(url, { type: "resume", credential: "wrong" })).ready, { closed: 1008 });
  const active = first.phone.waitUntilActive();
  await connect(url, { type: "pair", code: first.code }, 10);
  await active;
  assert.equal(second.phone.state, "pending");
  assert.deepEqual((await connect(url, { type: "pair", code: first.code })).ready, { closed: 1008 });
  await connect(url, { type: "pair", code: second.code }, 99);
  assert.equal((await first.phone.getDeviceStatus()).batteryPercent, 10);
  assert.equal((await second.phone.getDeviceStatus()).batteryPercent, 99);
  assert.equal((await first.phone.searchContacts("Test"))[0].name, "Test Contact");
  assert.equal((await first.phone.searchNotifications("Test"))[0].app, "example");
});

test("sends SMS sender and body filters and returns the full result", async t => {
  const { MobilePhone, url } = await fixture(t);
  const { phone, code } = MobilePhone.new();
  const { socket } = await connect(url, { type: "pair", code });
  const frame = once(socket, "message");
  const messages = await phone.searchMessages({ title: " 010 ", desc: " Test%_ " });
  const [raw] = await frame;
  const { operation, params } = JSON.parse(raw);
  assert.equal(operation, "messages.search");
  assert.deepEqual(params, { title: "010", desc: "Test%_" });
  assert.deepEqual(messages, [smsFixture]);

  for (const filters of [undefined, "Test", {}, { desc: " " }, { title: 123 }, { desc: "x".repeat(201) }]) {
    await assert.rejects(phone.searchMessages(filters), { code: "invalid_request" });
  }
});

test("reconnects the same handle and revokes its credential on close", async t => {
  const { MobilePhone, url } = await fixture(t);
  const { phone, code } = MobilePhone.new();
  const { socket, ready } = await connect(url, { type: "pair", code });
  const closed = once(socket, "close");
  socket.close();
  await closed;
  await assert.rejects(phone.getDeviceStatus(), { code: "offline" });
  const resumed = await connect(url, { type: "resume", credential: ready.credential });
  assert.equal(resumed.ready.type, "ready");
  assert.equal(phone.state, "active");
  phone.close();
  assert.equal(phone.state, "closed");
  assert.deepEqual((await connect(url, { type: "resume", credential: ready.credential })).ready, { closed: 1008 });
});

test("expires outstanding pairing codes", async t => {
  const { MobilePhone, url } = await fixture(t, { pairingLifetimeMs: 15 });
  const { phone, code } = MobilePhone.new();
  await assert.rejects(phone.waitUntilActive(), { code: "closed" });
  assert.deepEqual((await connect(url, { type: "pair", code })).ready, { closed: 1008 });
});
