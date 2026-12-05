/** Wire names match RoonNowPlayingAttributes.ContentState in the iOS app. */
export interface LiveContent {
  zoneID: string;
  zoneName: string;
  title: string;
  artist: string;
  isPlaying: boolean;
  artworkJPEG?: string;
}
export interface Playback {
  zoneID: string;
  zoneName: string;
  title: string;
  artist: string;
  isPlaying: boolean;
  stopped: boolean;
  imageKey?: string;
  expectedEndAt?: number;
}
export interface Registration {
  clientID: string;
  activityID: string;
  pushToken: string;
  zoneID: string;
  environment: "sandbox" | "production";
  expiresAt: number;
  timestamp: number;
}
export interface PushPayload {
  aps: {
    "timestamp": number;
    "event": "update" | "end";
    "content-state": LiveContent;
    "stale-date": number;
    "dismissal-date"?: number;
  };
}
export interface PushResult {
  status: number;
  reason?: string;
}
export interface PushSender {
  environment: "sandbox" | "production";
  send(registration: Registration, payload: PushPayload, priority: 5 | 10): Promise<PushResult>;
  close(): void;
}
export function validRegistration(value: unknown): value is Registration {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<Registration>;
  return (
    typeof r.clientID === "string" &&
    r.clientID.length > 0 &&
    r.clientID.length <= 128 &&
    typeof r.activityID === "string" &&
    /^[A-Za-z0-9-]{1,128}$/.test(r.activityID) &&
    typeof r.pushToken === "string" &&
    /^[a-fA-F0-9]{64,512}$/.test(r.pushToken) &&
    typeof r.zoneID === "string" &&
    r.zoneID.length > 0 &&
    r.zoneID.length <= 300 &&
    ["sandbox", "production"].includes(r.environment ?? "") &&
    Number.isFinite(r.expiresAt) &&
    Number.isFinite(r.timestamp)
  );
}
export function contentFor(playback: Playback, artworkJPEG?: string): LiveContent {
  const content: LiveContent = {
    zoneID: playback.zoneID,
    zoneName: playback.zoneName,
    title: playback.title || playback.zoneName,
    artist: playback.artist,
    isPlaying: playback.isPlaying,
    ...(artworkJPEG ? { artworkJPEG } : {}),
  };
  const bytes = () => Buffer.byteLength(JSON.stringify(content));
  if (bytes() > 3200) delete content.artworkJPEG;
  for (const field of ["title", "artist", "zoneName"] as const) {
    while (bytes() > 3200 && content[field].length > 1) {
      const characters = Array.from(content[field]);
      content[field] = characters.slice(0, Math.max(1, Math.floor(characters.length / 2))).join("");
    }
  }
  return content;
}
