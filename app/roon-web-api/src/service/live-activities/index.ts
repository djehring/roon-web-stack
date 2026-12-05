import path from "node:path";
import { logger, roon } from "@infrastructure";
import type { RoonServer, Zone } from "@model";
import { apnsConfig, APNsSender } from "./apns";
import { LiveActivityService } from "./service";

let singleton: LiveActivityService | undefined;
let timer: NodeJS.Timeout | undefined;
const covers = new Map<string, Promise<string | undefined>>();
function artwork(key: string) {
  let pending = covers.get(key);
  if (!pending) {
    pending = Promise.race([
      roon
        .getImage(key, { format: "image/jpeg", width: 56, height: 56, scale: "fit" })
        .then(({ image }) => (image.length <= 2300 ? image.toString("base64") : undefined)),
      new Promise<undefined>((resolve) => {
        const timeout = setTimeout(() => {
          resolve(undefined);
        }, 2000);
        timeout.unref();
      }),
    ]).catch(() => undefined);
    const oldest = covers.keys().next().value;
    if (covers.size >= 32 && oldest !== undefined) covers.delete(oldest);
    covers.set(key, pending);
  }
  return pending;
}
export function liveActivityService() {
  if (!singleton) {
    let sender: APNsSender | undefined;
    try {
      const config = apnsConfig();
      if (config) sender = new APNsSender(config);
    } catch {
      logger.error("Live Activity push configuration is invalid. Check the APNS settings and signing-key file.");
    }
    singleton = new LiveActivityService(
      process.env.LIVE_ACTIVITY_FILE || path.join(process.cwd(), "config", "live-activities.json"),
      sender,
      artwork,
      Date.now,
      (message) => {
        logger.info(message);
      }
    );
  }
  return singleton;
}
export async function startLiveActivities() {
  const service = liveActivityService();
  try {
    await service.open();
  } catch {
    logger.error("Could not load Live Activity subscriptions. Push updates are disabled.");
    return;
  }
  let paired: RoonServer | undefined;
  const zones = new Map<string, Zone>();
  const publish = (zone: Zone) => {
    const np = zone.now_playing;
    const isPlaying = zone.state === "playing" || zone.state === "loading";
    const position = np?.seek_position ?? zone.seek_position ?? 0;
    service.setPlayback({
      zoneID: zone.zone_id,
      zoneName: zone.display_name,
      title: np?.three_line.line1 || np?.two_line.line1 || np?.one_line.line1 || zone.display_name,
      artist: np?.three_line.line2 || np?.two_line.line2 || "",
      imageKey: np?.image_key,
      isPlaying,
      stopped: zone.state === "stopped" || (!np && !isPlaying),
      expectedEndAt:
        zone.state === "playing" && np?.length && np.length > 0
          ? Date.now() + Math.max(0, np.length - position) * 1000
          : undefined,
    });
  };
  roon.onServerPaired((core) => {
    paired = core;
    zones.clear();
    service.setConnected(true);
  });
  roon.onServerLost(() => {
    paired = undefined;
    zones.clear();
    service.setConnected(false);
  });
  roon.onZones((core, response, body) => {
    if (core !== paired) return;
    if (response === "Unsubscribed") {
      service.setConnected(false);
      return;
    }
    if (response === "Subscribed") service.setConnected(true);
    for (const zone of [...(body.zones ?? []), ...(body.zones_added ?? []), ...(body.zones_changed ?? [])]) {
      zones.set(zone.zone_id, zone);
      publish(zone);
    }
    for (const seek of body.zones_seek_changed ?? []) {
      const zone = zones.get(seek.zone_id);
      if (zone && seek.seek_position !== undefined) {
        zone.seek_position = seek.seek_position;
        if (zone.now_playing) zone.now_playing.seek_position = seek.seek_position;
        publish(zone);
      }
    }
    for (const id of body.zones_removed ?? []) {
      zones.delete(id);
      service.removeZone(id);
    }
  });
  timer = setInterval(() => {
    void service.tick().catch(() => {
      logger.error("Live Activity delivery failed.");
    });
  }, 5000);
  timer.unref();
}
export async function stopLiveActivities() {
  clearInterval(timer);
  await singleton?.close();
}
