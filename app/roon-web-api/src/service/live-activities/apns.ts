import { createHash, createPrivateKey, KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import http2, { ClientHttp2Session } from "node:http2";
import { PushPayload, PushResult, PushSender, Registration } from "./model";

export interface APNsConfig {
  keyID: string;
  teamID: string;
  privateKey: KeyObject;
  bundleID: string;
  environment: "sandbox" | "production";
}
export function apnsConfig(env: NodeJS.ProcessEnv = process.env): APNsConfig | undefined {
  const values = [env.APNS_KEY_FILE, env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_ENVIRONMENT];
  if (values.every((v) => !v)) return undefined;
  const { APNS_KEY_FILE: keyFile, APNS_KEY_ID: keyID, APNS_TEAM_ID: teamID, APNS_ENVIRONMENT: environment } = env;
  if (
    !keyFile ||
    !keyID ||
    !teamID ||
    !/^[A-Z0-9]{10}$/.test(keyID) ||
    !/^[A-Z0-9]{10}$/.test(teamID) ||
    (environment !== "sandbox" && environment !== "production")
  ) {
    throw new Error("Set APNS_KEY_FILE, APNS_KEY_ID, APNS_TEAM_ID and APNS_ENVIRONMENT (sandbox or production).");
  }
  const privateKey = createPrivateKey(fs.readFileSync(keyFile));
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("APNs requires a P-256 signing key.");
  }
  return {
    privateKey,
    keyID,
    teamID,
    bundleID: env.APNS_BUNDLE_ID || "com.djehring.roonremote",
    environment,
  };
}

export class APNsSender implements PushSender {
  readonly environment: APNsConfig["environment"];
  private connection?: ClientHttp2Session;
  private jwt?: { value: string; createdAt: number };
  constructor(
    private readonly config: APNsConfig,
    private readonly connect: typeof http2.connect = http2.connect,
    private readonly now: () => number = Date.now
  ) {
    this.environment = config.environment;
  }

  authorization(): string {
    const seconds = Math.floor(this.now() / 1000);
    if (!this.jwt || seconds - this.jwt.createdAt >= 3000 || seconds < this.jwt.createdAt) {
      const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: this.config.keyID })).toString("base64url");
      const claims = Buffer.from(JSON.stringify({ iss: this.config.teamID, iat: seconds })).toString("base64url");
      const input = `${header}.${claims}`;
      const signature = sign("sha256", Buffer.from(input), {
        key: this.config.privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      this.jwt = { value: `${input}.${signature}`, createdAt: seconds };
    }
    return `bearer ${this.jwt.value}`;
  }

  async send(registration: Registration, payload: PushPayload, priority: 5 | 10): Promise<PushResult> {
    if (registration.environment !== this.environment) throw new Error("APNs environment mismatch.");
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > 4096) throw new Error("Live Activity payload exceeds 4 KB.");
    if (!this.connection || this.connection.closed || this.connection.destroyed) {
      const authority =
        this.environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
      const connection = this.connect(authority);
      // Never log the session/request objects: their headers contain credentials.
      connection.on("error", () => {
        connection.destroy();
      });
      connection.on("goaway", () => {
        connection.close();
      });
      this.connection = connection;
    }
    const connection = this.connection;
    return await new Promise<PushResult>((resolve, reject) => {
      const request = connection.request({
        ":method": "POST",
        ":path": `/3/device/${registration.pushToken}`,
        "authorization": this.authorization(),
        "apns-push-type": "liveactivity",
        "apns-topic": `${this.config.bundleID}.push-type.liveactivity`,
        "apns-priority": String(priority),
        "apns-expiration": String(Math.floor(this.now() / 1000) + 120),
        "apns-collapse-id": createHash("sha256").update(registration.activityID).digest("hex"),
      });
      let status = 0;
      let response = "";
      request.setEncoding("utf8");
      request.setTimeout(10000, () => {
        request.destroy(new Error("APNs request timed out."));
      });
      request.on("response", (headers) => {
        status = Number(headers[":status"]);
      });
      request.on("data", (chunk: string) => {
        response += chunk;
        if (response.length > 4096) request.destroy(new Error("Invalid APNs response."));
      });
      request.on("error", () => {
        reject(new Error("APNs connection failed."));
      });
      request.on("close", () => {
        // A stream may close without an end/error after a connection reset.
        // Rejection after a successful end is harmless; unresolved sends must retry.
        reject(new Error("APNs stream closed."));
      });
      request.on("end", () => {
        let reason: string | undefined;
        try {
          const parsed = JSON.parse(response) as { reason?: unknown };
          if (typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          /* Success normally has an empty body. */
        }
        resolve({ status, reason });
      });
      request.end(body);
    });
  }
  close() {
    this.connection?.destroy();
    this.connection = undefined;
  }
}
