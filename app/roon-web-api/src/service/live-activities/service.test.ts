import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { contentFor, Playback, PushPayload, PushResult, PushSender, Registration } from "./model";
import { LiveActivityService } from "./service";

const token = "ab".repeat(32);
const input = { pushToken: token, zoneID: "office", environment: "sandbox" };
const track = (title = "Young Americans"): Playback => ({
  zoneID: "office",
  zoneName: "Office",
  title,
  artist: "David Bowie",
  isPlaying: true,
  stopped: false,
});
class Sender implements PushSender {
  environment = "sandbox" as const;
  send = jest.fn<Promise<PushResult>, [Registration, PushPayload, 5 | 10]>().mockResolvedValue({ status: 200 });
  close = jest.fn();
}
let directory: string;
let clock: number;
let sender: Sender;
let service: LiveActivityService;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "roon-live-"));
  clock = 1800000000000;
  sender = new Sender();
  service = new LiveActivityService(path.join(directory, "subscriptions.json"), sender, undefined, () => clock);
  await service.open();
  service.setConnected(true);
});
afterEach(async () => {
  await service.close();
  await fs.rm(directory, { recursive: true, force: true });
});
async function subscribe() {
  await service.register("phone", "activity", input);
}
function sent(index = 0) {
  return sender.send.mock.calls[index][1];
}

test("track and pause changes push full matching content without progress or volume floods", async () => {
  await subscribe();
  service.setPlayback({ ...track(), expectedEndAt: clock + 240000 });
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(1);
  expect(sent().aps["content-state"].title).toBe("Young Americans");
  expect(sent().aps["stale-date"]).toBe(Math.floor((clock + 285000) / 1000));
  for (let n = 0; n < 20; n++) {
    clock += 1000;
    service.setPlayback({ ...track(), expectedEndAt: clock + 240000 - (n + 1) * 1000 });
    await service.tick();
  }
  expect(sender.send).toHaveBeenCalledTimes(1);
  service.setPlayback(track("Win"));
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sent(1).aps.timestamp).toBeGreaterThan(sent().aps.timestamp);
  service.setPlayback({ ...track("Win"), isPlaying: false });
  await service.tick();
  expect(sent(2).aps["content-state"].isPlaying).toBe(false);
  expect(sent(2).aps).not.toHaveProperty("alert");
});

test("freshness renews sparingly, using low priority, and stops during disconnection", async () => {
  await subscribe();
  service.setPlayback(track());
  await service.tick();
  clock += 300000;
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sender.send.mock.calls[1][2]).toBe(5);
  service.setConnected(false);
  clock += 700000;
  await service.tick();
  service.setConnected(true);
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
  service.setPlayback(track("Fresh after reconnect"));
  await service.tick();
  expect(sent(2).aps["content-state"].title).toBe("Fresh after reconnect");
});

test("transient failures back off and retry the newest track rather than queueing obsolete ones", async () => {
  sender.send.mockRejectedValueOnce(new Error("offline"));
  await subscribe();
  service.setPlayback(track());
  await service.tick();
  for (let n = 0; n < 10; n++) await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(1);
  clock += 5000;
  service.setPlayback(track("Fascination"));
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sent(1).aps["content-state"].title).toBe("Fascination");
});

test("token rotation and room changes replace the old destination without extending lifetime", async () => {
  const first = await service.register("phone", "activity", input);
  service.setPlayback(track());
  await service.tick();
  clock += 100000;
  const replacement = await service.register("phone", "activity", {
    ...input,
    pushToken: "cd".repeat(32),
    zoneID: "kitchen",
  });
  service.setPlayback({ ...track("Kitchen track"), zoneID: "kitchen", zoneName: "Kitchen" });
  await service.tick();
  expect(replacement.expiresAt).toBe(first.expiresAt);
  expect(sender.send.mock.calls[1][0].pushToken).toBe("cd".repeat(32));
  expect(sent(1).aps["content-state"].zoneID).toBe("kitchen");
  service.setPlayback(track("Office changed"));
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
});

test("a late response to the previous token cannot remove its replacement", async () => {
  let release: ((value: PushResult) => void) | undefined;
  sender.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  await subscribe();
  service.setPlayback(track());
  while (!release)
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  await service.register("phone", "activity", { ...input, pushToken: "cd".repeat(32) });
  release({ status: 410 });
  await service.tick();
  expect(service.count).toBe(1);
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sender.send.mock.calls[1][0].pushToken).toBe("cd".repeat(32));
});

test("subscriptions and timestamp ordering survive restart with private file permissions", async () => {
  await subscribe();
  service.setPlayback(track());
  await service.tick();
  const timestamp = sent().aps.timestamp;
  expect((await fs.stat(service.file)).mode & 0o777).toBe(0o600);
  await service.close();
  service = new LiveActivityService(path.join(directory, "subscriptions.json"), sender, undefined, () => clock);
  await service.open();
  service.setConnected(true);
  service.setPlayback(track("Win"));
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(sent(1).aps.timestamp).toBeGreaterThan(timestamp);
});

test("unregistered tokens and expired activities are removed, without refreshing their TTL", async () => {
  sender.send.mockResolvedValueOnce({ status: 410, reason: "Unregistered" });
  await subscribe();
  service.setPlayback(track());
  await service.tick();
  expect(service.count).toBe(0);
  await subscribe();
  await service.tick();
  clock += 8 * 60 * 60 * 1000 + 1;
  await service.tick();
  expect(service.count).toBe(0);
  expect(JSON.parse(await fs.readFile(service.file, "utf8"))).toEqual([]);
});

test("stopping ends the activity after a short transition grace period", async () => {
  await subscribe();
  service.setPlayback(track());
  await service.tick();
  service.setPlayback({ ...track(), stopped: true, isPlaying: false });
  await service.tick();
  expect(sender.send).toHaveBeenCalledTimes(1);
  clock += 2000;
  await service.tick();
  expect(sent(1).aps.event).toBe("end");
  expect(sent(1).aps["dismissal-date"]).toBe(Math.floor(clock / 1000));
  expect(service.count).toBe(0);
});

test("client ownership, environment and token validation prevent cross-client mutation", async () => {
  await subscribe();
  await expect(service.register("stranger", "activity", input)).rejects.toMatchObject({ statusCode: 409 });
  await expect(service.register("phone", "activity", { ...input, pushToken: "invalid" })).rejects.toMatchObject({
    statusCode: 400,
  });
  await expect(service.register("phone", "activity", { ...input, environment: "production" })).rejects.toMatchObject({
    statusCode: 409,
  });
  await service.remove("stranger", "activity");
  expect(service.count).toBe(1);
  await service.remove("phone");
  expect(service.count).toBe(0);
});

test("oversized artwork and escaped metadata stay within the APNs payload limit", () => {
  const content = contentFor({ ...track("\u0001🎵".repeat(5000)), artist: "Artist".repeat(1000) }, "a".repeat(4000));
  expect(content.artworkJPEG).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(content))).toBeLessThanOrEqual(3200);
  expect(content.zoneID).toBe("office");
});
