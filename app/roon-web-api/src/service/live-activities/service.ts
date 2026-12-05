import fs from "node:fs/promises";
import path from "node:path";
import { contentFor, Playback, PushPayload, PushSender, Registration, validRegistration } from "./model";

interface Delivery extends Registration {
  fingerprint?: string;
  sentAt?: number;
  deadline?: number;
  failures: number;
  retryAt: number;
}
export class LiveActivityError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
  }
}

/** Independent of connected iPhone event streams; registrations survive a bridge restart. */
export class LiveActivityService {
  private registrations = new Map<string, Delivery>();
  private zones = new Map<string, Playback & { changedAt: number }>();
  private workers = new Map<string, Promise<void>>();
  private writes: Promise<void> = Promise.resolve();
  private connected = false;
  private ready = false;
  private closed = false;
  constructor(
    readonly file: string,
    private readonly sender?: PushSender,
    private readonly artwork: (key: string) => Promise<string | undefined> = () => Promise.resolve(undefined),
    private readonly now: () => number = Date.now,
    private readonly report: (message: string) => void = () => undefined
  ) {}

  get environment() {
    return this.sender?.environment;
  }
  get enabled() {
    return !!this.sender && this.ready && !this.closed;
  }
  get count() {
    return this.registrations.size;
  }

  async open() {
    try {
      const values: unknown = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (!Array.isArray(values) || values.length > 128 || !values.every(validRegistration)) {
        throw new Error("Invalid Live Activity subscription file.");
      }
      for (const r of values) {
        if (r.expiresAt > this.now()) this.registrations.set(this.key(r), { ...r, failures: 0, retryAt: 0 });
      }
      await fs.chmod(this.file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.ready = true;
  }

  async register(clientID: string, activityID: string, input: unknown) {
    if (!this.enabled) throw new LiveActivityError("Live Activity push is not configured on this bridge.", 503);
    if (!input || typeof input !== "object") throw new LiveActivityError("Invalid Live Activity registration.");
    const body = input as Partial<Registration>;
    const key = this.key({ clientID, activityID });
    const previous = this.registrations.get(key);
    const registration = {
      clientID,
      activityID,
      pushToken: body.pushToken,
      zoneID: body.zoneID,
      environment: body.environment,
      expiresAt: previous?.expiresAt ?? this.now() + 8 * 60 * 60 * 1000,
      timestamp: previous?.timestamp ?? 0,
    };
    if (!validRegistration(registration)) throw new LiveActivityError("Invalid Live Activity registration.");
    if (registration.environment !== this.environment)
      throw new LiveActivityError("The app and bridge use different APNs environments.", 409);
    if (previous && previous.expiresAt <= this.now())
      throw new LiveActivityError("This Live Activity has expired.", 410);
    if (
      !previous &&
      (this.registrations.size >= 128 ||
        [...this.registrations.values()].filter((r) => r.clientID === clientID).length >= 4)
    ) {
      throw new LiveActivityError("Too many Live Activity subscriptions.", 429);
    }
    if ([...this.registrations.values()].some((r) => r.pushToken === registration.pushToken && this.key(r) !== key)) {
      throw new LiveActivityError("This Live Activity token is already registered.", 409);
    }
    // Repeated registrations do not force a duplicate push or extend the 8-hour lifetime.
    if (previous?.pushToken === registration.pushToken && previous.zoneID === registration.zoneID)
      return { expiresAt: previous.expiresAt };
    this.registrations.set(key, { ...registration, failures: 0, retryAt: 0 });
    try {
      await this.persist();
    } catch {
      if (previous) this.registrations.set(key, previous);
      else this.registrations.delete(key);
      throw new LiveActivityError("Could not save Live Activity registration.", 503);
    }
    this.wake();
    return { expiresAt: registration.expiresAt };
  }

  async remove(clientID: string, activityID?: string) {
    for (const [key, r] of this.registrations) {
      if (r.clientID === clientID && (!activityID || r.activityID === activityID)) this.registrations.delete(key);
    }
    await this.persist();
  }
  setConnected(connected: boolean) {
    this.connected = connected;
    // After reconnect, wait for a fresh room snapshot; never revive cached pre-disconnect data.
    if (!connected) this.zones.clear();
  }
  setPlayback(playback: Playback) {
    const previous = this.zones.get(playback.zoneID);
    this.zones.set(playback.zoneID, {
      ...playback,
      changedAt: previous?.stopped === playback.stopped ? previous.changedAt : this.now(),
    });
    this.wake();
  }
  removeZone(zoneID: string) {
    const previous = this.zones.get(zoneID);
    if (previous) this.setPlayback({ ...previous, stopped: true, isPlaying: false });
  }
  private key(r: Pick<Registration, "clientID" | "activityID">) {
    return `${r.clientID}/${r.activityID}`;
  }
  private wake() {
    void this.tick().catch(() => {
      this.report("Live Activity background delivery failed.");
    });
  }

  async tick() {
    if (!this.enabled) return;
    for (const [key, r] of this.registrations) {
      if (r.expiresAt <= this.now()) {
        this.registrations.delete(key);
        await this.persist();
      }
    }
    await Promise.all(
      [...this.registrations.keys()].map((key) => {
        let worker = this.workers.get(key);
        if (!worker) {
          worker = this.drain(key).finally(() => {
            this.workers.delete(key);
          });
          this.workers.set(key, worker);
        }
        return worker;
      })
    );
  }

  private async drain(key: string) {
    const sender = this.sender;
    if (!sender) return;
    while (this.canSend()) {
      const r = this.registrations.get(key);
      if (!r || r.retryAt > this.now()) return;
      const zone = this.zones.get(r.zoneID);
      if (!zone || (zone.stopped && this.now() - zone.changedAt < 2000)) return;
      const fingerprint = JSON.stringify([
        zone.zoneID,
        zone.zoneName,
        zone.title,
        zone.artist,
        zone.isPlaying,
        zone.stopped,
        zone.imageKey,
      ]);
      const changed = r.fingerprint !== fingerprint;
      const seeked =
        zone.expectedEndAt !== undefined &&
        r.deadline !== undefined &&
        Math.abs(zone.expectedEndAt - r.deadline) > 15000;
      if (!changed && !seeked && this.now() - (r.sentAt ?? 0) < 300000) return;
      let cover: string | undefined;
      try {
        if (zone.imageKey && !zone.stopped) cover = await this.artwork(zone.imageKey);
      } catch {
        /* Metadata can arrive without art. */
      }
      // Token rotation, room changes and newer tracks can arrive during artwork I/O.
      if (this.registrations.get(key) !== r || this.zones.get(r.zoneID) !== zone) continue;
      const content = contentFor(zone, cover);
      r.timestamp = Math.max(Math.floor(this.now() / 1000), r.timestamp + 1);
      const staleAt = zone.stopped
        ? this.now()
        : Math.min(this.now() + 600000, (zone.expectedEndAt ?? Infinity) + 45000);
      const payload: PushPayload = {
        aps: {
          "timestamp": r.timestamp,
          "event": zone.stopped ? "end" : "update",
          "content-state": content,
          "stale-date": Math.floor(Math.max(this.now() + (zone.stopped ? 0 : 15000), staleAt) / 1000),
          ...(zone.stopped ? { "dismissal-date": Math.floor(this.now() / 1000) } : {}),
        },
      };
      try {
        await this.persist(); // Preserve timestamp ordering even if the bridge restarts mid-request.
        if (this.registrations.get(key) !== r || !this.canSend()) continue;
        const result = await sender.send(r, payload, changed ? 10 : 5);
        if (this.registrations.get(key) !== r) continue;
        if (result.status === 200) {
          if (zone.stopped) {
            this.registrations.delete(key);
            await this.persist();
            return;
          }
          r.fingerprint = fingerprint;
          r.sentAt = this.now();
          r.deadline = zone.expectedEndAt;
          r.failures = 0;
          r.retryAt = 0;
          this.report("Live Activity update accepted by APNs.");
        } else if (
          result.status === 410 ||
          ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"].includes(result.reason ?? "")
        ) {
          this.registrations.delete(key);
          await this.persist();
          this.report("Removed an expired or invalid Live Activity token.");
          return;
        } else {
          this.backoff(r);
          this.report(`APNs rejected Live Activity update (${result.status}).`);
          return;
        }
      } catch {
        if (this.registrations.get(key) !== r) continue;
        this.backoff(r);
        this.report("Live Activity delivery will retry after a connection or storage failure.");
        return;
      }
    }
  }
  private backoff(r: Delivery) {
    r.failures += 1;
    r.retryAt = this.now() + Math.min(300000, 5000 * 2 ** Math.min(r.failures - 1, 6));
  }
  private canSend() {
    return this.enabled && this.connected;
  }
  private persist() {
    const data = JSON.stringify(
      [...this.registrations.values()].map(
        (r): Registration => ({
          clientID: r.clientID,
          activityID: r.activityID,
          pushToken: r.pushToken,
          zoneID: r.zoneID,
          environment: r.environment,
          expiresAt: r.expiresAt,
          timestamp: r.timestamp,
        })
      )
    );
    const write = this.writes
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const temporary = `${this.file}.tmp`;
        await fs.writeFile(temporary, data, { mode: 0o600 });
        await fs.chmod(temporary, 0o600);
        await fs.rename(temporary, this.file);
      });
    this.writes = write;
    return write;
  }
  async close() {
    this.closed = true;
    this.sender?.close();
    await Promise.allSettled([...this.workers.values()]);
    await this.writes;
  }
}
