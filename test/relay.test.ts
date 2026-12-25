import assert from "node:assert/strict";
import { once } from "node:events";
import { connect as connectTcp } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { MobilePhone, newMobilePhoneServer, type MessageFilters, type MessageSummary, type MobilePhoneServerOptions } from "mrpc";

const smsFixture: MessageSummary = { address: "+15550100001", body: "Test%_ " + "long ".repeat(250) + "message", timestamp: 1 };

function fixture(t: TestContext, options?: MobilePhoneServerOptions) {
  const server = newMobilePhoneServer(options);
  t.after(() => server.close());
  return server;
}

type AuthFrame = { type: "pair"; code: string } | { type: "resume"; credential: string };
type AuthResponse = { type: "ready"; credential: string } | { closed: number };

async function connect(url: string, auth: AuthFrame, batteryPercent = 73) {
  const socket = new WebSocket(url);
  const result = Promise.race<AuthResponse>([
    once(socket, "message").then(([raw]) => JSON.parse(String(raw)) as AuthResponse),
    once(socket, "close").then(([code]) => ({ closed: Number(code) }))
  ]);
  await once(socket, "open");
  socket.send(JSON.stringify(auth));
  const ready = await result;
  if (!("closed" in ready)) {
    socket.on("message", raw => {
      const values = {
        "device.status": { batteryPercent, charging: true },
        "contacts.search": [{ name: "Test Contact", number: "+15550100001" }],
        "messages.search": [smsFixture],
        "notifications.search": [{ app: "example", title: "Test", text: "Fixture", timestamp: 1 }]
      };
      const request = JSON.parse(raw.toString()) as { id: string; operation: keyof typeof values };
      socket.send(JSON.stringify({ type: "result", id: request.id, ok: true, value: values[request.operation] }));
    });
  }
  return { socket, ready };
}

test("rejects invalid auth, consumes codes once, and isolates phone handles", async t => {
  const server = fixture(t);
  const first = MobilePhone.new(server);
  const second = MobilePhone.new(server);
  const url = await server.getUrl();
  assert.equal("url" in server, false);
  assert.equal("code" in first, false);
  assert.equal("state" in first, false);
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+\/phone$/);
  assert.equal(first.getState(), "pending");
  await assert.rejects(first.getDeviceStatus(), { code: "offline" });
  assert.match(first.getCode(), /^[0-9]{6}$/);
  assert.match(second.getCode(), /^[0-9]{6}$/);
  assert.notEqual(first.getCode(), second.getCode());
  assert.deepEqual((await connect(url, { type: "pair", code: "wrong" })).ready, { closed: 1008 });
  assert.deepEqual((await connect(url, { type: "resume", credential: "wrong" })).ready, { closed: 1008 });
  const active = first.waitUntilActive();
  await connect(url, { type: "pair", code: first.getCode() }, 10);
  await active;
  assert.equal(second.getState(), "pending");
  assert.deepEqual((await connect(url, { type: "pair", code: first.getCode() })).ready, { closed: 1008 });
  await connect(url, { type: "pair", code: second.getCode() }, 99);
  assert.equal((await first.getDeviceStatus()).batteryPercent, 10);
  assert.equal((await second.getDeviceStatus()).batteryPercent, 99);
  assert.equal((await first.searchContacts("Test"))[0].name, "Test Contact");
  assert.equal((await first.searchNotifications("Test"))[0].app, "example");
});

test("sends SMS sender and body filters and returns the full result", async t => {
  const server = fixture(t);
  const phone = MobilePhone.new(server);
  const { socket } = await connect(await server.getUrl(), { type: "pair", code: phone.getCode() });
  const frame = once(socket, "message");
  const messages = await phone.searchMessages({ title: " 010 ", desc: " Test%_ " });
  const [raw] = await frame;
  const { operation, params } = JSON.parse(String(raw)) as { operation: string; params: unknown };
  assert.equal(operation, "messages.search");
  assert.deepEqual(params, { title: "010", desc: "Test%_" });
  assert.deepEqual(messages, [smsFixture]);

  for (const filters of [undefined, "Test", {}, { desc: " " }, { title: 123 }, { desc: "x".repeat(201) }]) {
    // JavaScript callers can pass malformed filters despite the TypeScript API.
    await assert.rejects(phone.searchMessages(filters as MessageFilters), { code: "invalid_request" });
  }
});

test("reconnects the same handle and revokes its credential on close", async t => {
  const server = fixture(t);
  const phone = MobilePhone.new(server);
  const url = await server.getUrl();
  const { socket, ready } = await connect(url, { type: "pair", code: phone.getCode() });
  assert.ok("credential" in ready);
  const closed = once(socket, "close");
  socket.close();
  await closed;
  await assert.rejects(phone.getDeviceStatus(), { code: "offline" });
  const resumed = await connect(url, { type: "resume", credential: ready.credential });
  assert.ok("type" in resumed.ready);
  assert.equal(resumed.ready.type, "ready");
  assert.equal(phone.getState(), "active");
  phone.close();
  assert.equal(phone.getState(), "closed");
  assert.deepEqual((await connect(url, { type: "resume", credential: ready.credential })).ready, { closed: 1008 });
});

test("expires outstanding pairing codes", async t => {
  const server = fixture(t, { pairingLifetimeMs: 15 });
  const phone = MobilePhone.new(server);
  await assert.rejects(phone.waitUntilActive(), { code: "closed" });
  assert.deepEqual((await connect(await server.getUrl(), { type: "pair", code: phone.getCode() })).ready, { closed: 1008 });
});

test("cleans up phone handles if the listener cannot start", async t => {
  const listening = fixture(t);
  const occupiedPort = Number(new URL(await listening.getUrl()).port);
  const server = fixture(t, { port: occupiedPort });
  const phone = MobilePhone.new(server);
  await assert.rejects(server.getUrl(), { code: "EADDRINUSE" });
  await assert.rejects(phone.waitUntilActive(), { code: "closed" });
  assert.throws(() => MobilePhone.new(server), { code: "closed" });
  await server.close();
});

test("closes the server before it starts listening", async t => {
  const server = fixture(t);
  const phone = MobilePhone.new(server);
  await server.close();
  assert.equal(phone.getState(), "closed");
  assert.throws(() => MobilePhone.new(server), { code: "closed" });
  assert.throws(() => newMobilePhoneServer({ host: "0.0.0.0" }), /TLS/);
});

test("shuts down while clients are still sending headers or negotiating TLS", async t => {
  for (const [scheme, tls] of [["HTTP", undefined], ["HTTPS", {}]] as const) {
    await t.test(scheme, async subtest => {
      const server = fixture(subtest, { tls });
      const { hostname, port } = new URL(await server.getUrl());
      const client = connectTcp(Number(port), hostname);
      try {
        await once(client, "connect");
        if (!tls) client.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
        await delay(25);
        const disconnected = once(client, "close", { signal: AbortSignal.timeout(1_000) });
        await Promise.all([server.close(), disconnected]);
      } finally {
        client.destroy();
      }
    });
  }
});
