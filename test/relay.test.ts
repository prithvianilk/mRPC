import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { connect as connectTcp } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createFcmWakeSender, createGoogleMetadataTokenProvider, FcmSendError, GoogleIdentityError, MobilePhone, newMobilePhoneServer, type MessageFilters, type MessageSummary, type MobilePhoneServerOptions, type RelayFcmOptions, type WakeFailure } from "mrpc";

const smsFixture: MessageSummary = { address: "+12025550101", body: "Test%_ " + "long ".repeat(250) + "message", timestamp: 1 };

function fixture(t: TestContext, options?: MobilePhoneServerOptions) {
  const server = newMobilePhoneServer(options);
  t.after(() => server.close());
  return server;
}

type AuthFrame = { type: "pair"; code: string } | { type: "resume"; credential: string };
type AuthResponse = { type: "ready"; credential: string; wake: boolean } | { closed: number };

async function connect(url: string, auth: AuthFrame, batteryPercent = 73) {
  const socket = new WebSocket(url);
  const result = Promise.race<AuthResponse>([
    once(socket, "message").then(([raw]) => JSON.parse(String(raw)) as AuthResponse),
    once(socket, "close").then(([code]) => ({ closed: Number(code) }))
  ]);
  socket.on("message", raw => {
    const values = {
      "device.status": { batteryPercent, charging: true },
      "contacts.search": [{ name: "Test Contact", number: "+12025550101" }],
      "messages.search": [smsFixture],
      "notifications.search": [{ app: "example", title: "Test", text: "Fixture", timestamp: 1 }]
    };
    const request = JSON.parse(raw.toString()) as { id: string; operation: keyof typeof values };
    if (Object.hasOwn(values, request.operation)) {
      socket.send(JSON.stringify({ type: "result", id: request.id, ok: true, value: values[request.operation] }));
    }
  });
  await once(socket, "open");
  socket.send(JSON.stringify(auth));
  const ready = await result;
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


test("sends a quota-project wake and exposes only the HTTP rejection status", async t => {
  let requestDetails: unknown;
  let status = 200;
  const fcm = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requestDetails = {
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      quota: request.headers["x-goog-user-project"],
      body: JSON.parse(body)
    };
    response.writeHead(status).end("synthetic response body");
  });
  fcm.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => fcm.close(() => resolve())));
  await once(fcm, "listening");
  const address = fcm.address();
  assert.ok(address && typeof address !== "string");
  const send = createFcmWakeSender({
    origin: `http://127.0.0.1:${address.port}`, projectId: "fixture-target",
    quotaProject: "fixture-quota", getAccessToken: async () => "synthetic-oauth"
  });
  await send("synthetic-device");
  assert.deepEqual(requestDetails, {
    method: "POST", path: "/v1/projects/fixture-target/messages:send",
    authorization: "Bearer synthetic-oauth", quota: "fixture-quota",
    body: { message: { token: "synthetic-device", data: { type: "wake" }, android: { priority: "HIGH", ttl: "30s" } } }
  });
  status = 403;
  await assert.rejects(send("synthetic-device"), error =>
    error instanceof FcmSendError && error.getHttpStatus() === 403 && error.message === "offline");
});


async function sleepPhone(url: string, phone: MobilePhone, device: string) {
  const { socket, ready } = await connect(url, { type: "pair", code: phone.getCode() });
  assert.ok("credential" in ready && ready.wake);
  const ack = once(socket, "message", { signal: AbortSignal.timeout(2000) });
  socket.send(JSON.stringify({ type: "wake.register", token: device }));
  assert.equal(JSON.parse(String((await ack)[0])).type, "wake.registered");
  const closed = once(socket, "close", { signal: AbortSignal.timeout(2000) });
  socket.close();
  await closed;
  const deadline = performance.now() + 2000;
  while (phone.getState() === "active" && performance.now() < deadline) await delay(5);
  assert.equal(phone.getState(), "offline");
  return ready.credential;
}

test("normal startup preflights identity and shares renewal across offline RPCs", async t => {
  const seen: Array<{ authorization: string | undefined; token: string }> = [];
  const events = new EventEmitter();
  const fcm = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    seen.push({ authorization: request.headers.authorization, token: JSON.parse(body).message.token });
    response.writeHead(200).end();
    events.emit("send");
  });
  fcm.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => fcm.close(() => resolve())));
  await once(fcm, "listening");
  const address = fcm.address();
  assert.ok(address && typeof address !== "string");

  let now = Date.now();
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let tokensIssued = 0;
  const server = fixture(t, {
    fcm: {
      projectId: "fixture-target", origin: `http://127.0.0.1:${address.port}`,
      tokenProvider: async () => {
        const issued = ++tokensIssued;
        if (issued > 1) await delay(10);
        return { accessToken: `synthetic-${issued}`, expiresAt: now + 60_000 };
      }
    }
  });
  const url = await server.getUrl();
  assert.equal(tokensIssued, 1);
  const direct = MobilePhone.new(server);
  const directLink = await connect(url, { type: "pair", code: direct.getCode() });
  await direct.getDeviceStatus();
  assert.equal(seen.length, 0);
  directLink.socket.close();
  direct.close();

  const first = MobilePhone.new(server);
  const firstCredential = await sleepPhone(url, first, "fixture-A");
  const sendOne = once(events, "send", { signal: AbortSignal.timeout(2000) });
  const initial = first.getDeviceStatus();
  await sendOne;
  const firstLink = await connect(url, { type: "resume", credential: firstCredential });
  assert.deepEqual(await initial, { batteryPercent: 73, charging: true });
  assert.equal(tokensIssued, 1);
  first.close();
  firstLink.socket.close();

  const second = MobilePhone.new(server);
  const secondCredential = await sleepPhone(url, second, "fixture-B");
  const third = MobilePhone.new(server);
  const thirdCredential = await sleepPhone(url, third, "fixture-C");
  now += 50_000; // Refresh before the original 60-second token expires.
  const sentBoth = new Promise<void>(resolve => {
    const onSend = () => {
      if (seen.length === 3) {
        events.off("send", onSend);
        resolve();
      }
    };
    events.on("send", onSend);
  });
  const replies = Promise.all([second.getDeviceStatus(), second.getDeviceStatus(), third.getDeviceStatus()]);
  await Promise.race([sentBoth, delay(2000, undefined, { ref: false }).then(() => { throw Error("No fixture wake"); })]);
  await Promise.all([
    connect(url, { type: "resume", credential: secondCredential }),
    connect(url, { type: "resume", credential: thirdCredential })
  ]);
  await replies;
  assert.equal(tokensIssued, 2);
  assert.deepEqual(seen.sort((a, b) => a.token.localeCompare(b.token)), [
    { authorization: "Bearer synthetic-1", token: "fixture-A" },
    { authorization: "Bearer synthetic-2", token: "fixture-B" },
    { authorization: "Bearer synthetic-2", token: "fixture-C" }
  ]);
});

test("missing or invalid identity fails startup with redacted errors", async t => {
  assert.throws(() => newMobilePhoneServer({ fcm: { projectId: "fixture-target" } as RelayFcmOptions }),
    /requires a renewable Google token provider/);
  for (const provider of [
    async () => { throw new Error("synthetic-private-provider-error"); },
    async () => ({ accessToken: "synthetic-private-token", expiresAt: Date.now() - 10 }),
    async () => ({ accessToken: "synthetic malformed token", expiresAt: Date.now() + 60_000 })
  ]) {
    const server = fixture(t, { fcm: { projectId: "fixture-target", tokenProvider: provider } });
    await assert.rejects(server.getUrl(), err => err instanceof GoogleIdentityError &&
      err.message === "FCM could not obtain a valid access token from the configured Google identity." &&
      err.cause === undefined);
  }
});

test("closing during identity preflight aborts the provider and avoids starting a listener", async t => {
  const events = new EventEmitter();
  let signal: AbortSignal | undefined;
  const server = fixture(t, {
    fcm: { projectId: "fixture-target", tokenProvider: async current => {
      signal = current;
      events.emit("started");
      return new Promise(() => {});
    } }
  });
  await once(events, "started", { signal: AbortSignal.timeout(2000) });
  await server.close();
  assert.equal(signal?.aborted, true);
  await assert.rejects(server.getUrl(), GoogleIdentityError);
});

test("an HTTP rejection reports only the status and refreshes after a 401", async t => {
  const failures: WakeFailure[] = [];
  const events = new EventEmitter();
  const headers: Array<string | undefined> = [];
  const fcm = createHttpServer((request, response) => {
    headers.push(request.headers.authorization);
    request.resume();
    response.writeHead(401).end("synthetic-private-fcm-body");
  });
  fcm.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => fcm.close(() => resolve())));
  await once(fcm, "listening");
  const address = fcm.address();
  assert.ok(address && typeof address !== "string");
  let issues = 0;
  const server = fixture(t, {
    fcm: {
      projectId: "fixture-target", origin: `http://127.0.0.1:${address.port}`,
      tokenProvider: async () => ({ accessToken: `synthetic-${++issues}`, expiresAt: Date.now() + 60_000 }),
      onWakeFailure: failure => { failures.push(failure); events.emit("failure"); }
    }
  });
  const url = await server.getUrl();
  for (const label of ["fixture-private-one", "fixture-private-two"]) {
    const phone = MobilePhone.new(server);
    await sleepPhone(url, phone, label);
    const reported = once(events, "failure", { signal: AbortSignal.timeout(2000) });
    const rpc = assert.rejects(phone.getDeviceStatus(), { code: "closed" });
    await reported;
    phone.close(); // The SDK still lets the phone reconnect independently after a rejected push.
    await rpc;
  }
  assert.deepEqual(failures, [{ kind: "fcm", httpStatus: 401 }, { kind: "fcm", httpStatus: 401 }]);
  assert.deepEqual(headers, ["Bearer synthetic-1", "Bearer synthetic-2"]);
});

test("metadata provider verifies the local service response and hides upstream errors", async () => {
  const provider = createGoogleMetadataTokenProvider(async (url, init) => {
    assert.match(String(url), /^http:\/\/169\.254\.169\.254\//);
    assert.deepEqual(init?.headers, { "Metadata-Flavor": "Google" });
    assert.equal(init?.redirect, "error");
    return Response.json({ access_token: "synthetic-metadata", token_type: "Bearer", expires_in: 60 },
      { headers: { "Metadata-Flavor": "Google" } });
  });
  const token = await provider(new AbortController().signal);
  assert.equal(token.accessToken, "synthetic-metadata");
  assert.ok(token.expiresAt > Date.now());

  const invalid = createGoogleMetadataTokenProvider(async () =>
    Response.json({ access_token: "synthetic-untrusted" }));
  await assert.rejects(invalid(new AbortController().signal), GoogleIdentityError);
});


test("renewal failure is redacted and does not attempt a push with the expired token", async t => {
  let now = Date.now();
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let issued = false;
  const events = new EventEmitter();
  const server = fixture(t, { fcm: {
    projectId: "fixture-target",
    // A failed provider must never make a request. The mock origin also prevents live FCM.
    origin: "http://127.0.0.1:1",
    tokenProvider: async () => {
      if (issued) throw new Error("synthetic-private-refresh-error");
      issued = true;
      return { accessToken: "synthetic-startup-token", expiresAt: now + 60_000 };
    },
    onWakeFailure: failure => events.emit("failure", failure)
  } });
  const url = await server.getUrl();
  const phone = MobilePhone.new(server);
  await sleepPhone(url, phone, "synthetic-registration-token");
  now += 61_000;
  const reported = once(events, "failure", { signal: AbortSignal.timeout(2000) });
  const rpc = assert.rejects(phone.getDeviceStatus(), { code: "closed" });
  const [failure] = await reported;
  assert.deepEqual(failure, { kind: "identity" });
  phone.close();
  await rpc;
});
