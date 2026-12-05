import { generateKeyPairSync, verify } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { apnsConfig, APNsSender } from "./apns";
import { PushPayload, Registration } from "./model";

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const config = {
  privateKey: keys.privateKey,
  keyID: "ABCDEFGHIJ",
  teamID: "37A49A3WRU",
  bundleID: "com.djehring.roonremote",
  environment: "sandbox" as const,
};

test("provider JWT uses ES256/P1363, is reused and rotates before the one-hour deadline", () => {
  let now = 1800000000000;
  const sender = new APNsSender(config, http2.connect, () => now);
  const value = sender.authorization().slice(7);
  const [header, payload, signature] = value.split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "ES256", kid: config.keyID });
  expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({ iss: config.teamID, iat: now / 1000 });
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url")
    )
  ).toBe(true);
  now += 25 * 60 * 1000;
  expect(sender.authorization().slice(7)).toBe(value);
  now += 25 * 60 * 1000;
  expect(sender.authorization().slice(7)).not.toBe(value);
  sender.close();
});

test("HTTP/2 transport sends the correct topic, environment, priority and full payload", async () => {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
  });
  const requests: { headers: http2.IncomingHttpHeaders; body: string }[] = [];
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      requests.push({ headers, body });
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const authorities: string[] = [];
  const sender = new APNsSender(config, ((authority) => {
    authorities.push(String(authority));
    return http2.connect(origin);
  }) as typeof http2.connect);
  const registration: Registration = {
    clientID: "phone",
    activityID: "live",
    pushToken: "ab".repeat(32),
    zoneID: "office",
    environment: "sandbox",
    timestamp: 0,
    expiresAt: Date.now() + 100000,
  };
  const payload: PushPayload = {
    aps: {
      "timestamp": 1800000000,
      "event": "update",
      "stale-date": 1800000300,
      "content-state": { zoneID: "office", zoneName: "Office", title: "Win", artist: "David Bowie", isPlaying: true },
    },
  };
  try {
    expect((await sender.send(registration, payload, 10)).status).toBe(200);
    expect((await sender.send(registration, payload, 5)).status).toBe(200);
    expect(authorities).toEqual(["https://api.sandbox.push.apple.com"]);
    expect(requests[0].headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${registration.pushToken}`,
      "apns-topic": "com.djehring.roonremote.push-type.liveactivity",
      "apns-push-type": "liveactivity",
      "apns-priority": "10",
    });
    expect(requests[1].headers["apns-priority"]).toBe("5");
    expect(JSON.parse(requests[0].body)).toEqual(payload);
    await expect(sender.send({ ...registration, environment: "production" }, payload, 10)).rejects.toThrow(
      "environment mismatch"
    );
  } finally {
    sender.close();
    sessions.forEach((session) => {
      session.destroy();
    });
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

test("an absent key disables push and partial configuration fails closed", () => {
  expect(apnsConfig({})).toBeUndefined();
  expect(() => apnsConfig({ APNS_KEY_ID: "ABCDEFGHIJ" })).toThrow("Set APNS_KEY_FILE");
});
