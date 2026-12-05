import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { roon } from "@infrastructure";
import type { RoonServer, Zone } from "@model";
import { liveActivityService, startLiveActivities, stopLiveActivities } from "./index";

jest.mock("@infrastructure", () => ({
  roon: { onZones: jest.fn(), onServerPaired: jest.fn(), onServerLost: jest.fn() },
  logger: { info: jest.fn(), error: jest.fn() },
}));
jest.mock("./apns", () => ({ apnsConfig: () => undefined }));

test("raw Roon events feed live activity state without a phone stream, including zero seeks and replaced Cores", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "roon-live-events-"));
  const previousFile = process.env.LIVE_ACTIVITY_FILE;
  process.env.LIVE_ACTIVITY_FILE = path.join(directory, "subscriptions.json");
  const now = 1800000000000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  try {
    await startLiveActivities();
    const service = liveActivityService();
    const playback = jest.spyOn(service, "setPlayback");
    const connected = jest.spyOn(service, "setConnected");
    const paired = jest.mocked(roon.onServerPaired).mock.calls[0][0];
    const lost = jest.mocked(roon.onServerLost).mock.calls[0][0];
    const zones = jest.mocked(roon.onZones).mock.calls[0][0];
    const core = { core_id: "core" } as RoonServer;
    const zone = {
      zone_id: "office",
      display_name: "Office",
      state: "playing",
      now_playing: {
        three_line: { line1: "Young Americans", line2: "David Bowie" },
        length: 240,
        seek_position: 60,
      },
    } as Zone;
    paired(core);
    zones(core, "Subscribed", { zones: [zone] });
    expect(playback).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Young Americans", artist: "David Bowie", expectedEndAt: now + 180000 })
    );
    zones(core, "Changed", { zones_seek_changed: [{ zone_id: "office", seek_position: 0 }] });
    expect(playback).toHaveBeenLastCalledWith(expect.objectContaining({ expectedEndAt: now + 240000 }));
    zones(core, "Changed", { zones_changed: [{ ...zone, state: "loading" }] });
    expect(playback).toHaveBeenLastCalledWith(expect.objectContaining({ isPlaying: true, expectedEndAt: undefined }));
    zones(core, "Changed", { zones_changed: [{ ...zone, state: "paused" }] });
    expect(playback).toHaveBeenLastCalledWith(expect.objectContaining({ isPlaying: false, stopped: false }));
    zones(core, "Changed", { zones_removed: ["office"] });
    expect(playback).toHaveBeenLastCalledWith(expect.objectContaining({ stopped: true }));
    lost(core);
    expect(connected).toHaveBeenLastCalledWith(false);
    const replacement = { core_id: "core" } as RoonServer;
    paired(replacement);
    playback.mockClear();
    zones(core, "Changed", { zones: [zone] });
    zones(core, "Unsubscribed", {});
    expect(playback).not.toHaveBeenCalled();
    expect(connected).toHaveBeenLastCalledWith(true);
    zones(replacement, "Unsubscribed", {});
    expect(connected).toHaveBeenLastCalledWith(false);
  } finally {
    await stopLiveActivities();
    clock.mockRestore();
    if (previousFile === undefined) delete process.env.LIVE_ACTIVITY_FILE;
    else process.env.LIVE_ACTIVITY_FILE = previousFile;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
