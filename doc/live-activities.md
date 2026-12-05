# Live Activity push updates

House Remote starts a push-enabled Live Activity when opened with a playing
room. It registers that activity's token and selected room with this bridge.
The bridge then sends track, room and playback changes through Apple Push
Notification service (APNs), independently of the phone's event stream or app
process. The same Live Activity is mirrored to the Watch Smart Stack. Native
Watch-face complications still use Watch Connectivity and WidgetKit.

## Configuration

Create or use an Apple Developer APNs signing key authorised for the app's
bundle ID and the intended APNs environment. Store its `.p8` file privately on
the bridge host, readable by the bridge process only (`chmod 600`). Never commit
it or copy it into the iPhone app. `.p8` files are ignored by this repository.

Set these in the bridge process environment, or its working directory's `.env`:

```dotenv
APNS_KEY_FILE=/absolute/private/path/AuthKey_KEYID.p8
APNS_KEY_ID=YOUR_KEY_ID
APNS_TEAM_ID=YOUR_TEAM_ID
APNS_ENVIRONMENT=sandbox
APNS_BUNDLE_ID=com.djehring.roonremote
```

The Key ID and Team ID must each contain ten uppercase letters/digits. The
bundle ID defaults to the value above. For the local macOS LaunchAgent, the
working directory is `app/roon-web-api`, so use `app/roon-web-api/.env` or its
LaunchAgent environment. A repository-root `.env` is not read by that process.

The bridge supports one APNs environment per process:

| App installation | Bridge environment | App entitlement |
| --- | --- | --- |
| Xcode Debug / development signing | `sandbox` | `development` |
| Release / distribution signing | `production` | `production` |

Use a signing key authorised for the selected environment. For Apple's
topic-specific keys, select the app's Bundle ID `com.djehring.roonremote` in
the portal's topic list. The bridge sends the Live Activity request with the
APNs topic header `com.djehring.roonremote.push-type.liveactivity`. Development and production
phones require separate bridge processes if both must receive push updates.

For Docker, pass the variables to the backend container and mount the key
read-only; `APNS_KEY_FILE` must be the path **inside** that container. Keep the
existing config volume so subscriptions survive restarts. No inbound Internet
port is required: APNs uses outbound HTTPS/HTTP2 on port 443. The phone must
reach the existing bridge API to register or change rooms.

Restart the bridge after configuration, then open House Remote on the phone
with music playing. Existing local-only cards are replaced with push-enabled
ones. Without a key, push registration returns `503`; bounded local updates
still work while the phone app is running. Partial/invalid configuration logs
a generic error and disables push delivery without stopping the bridge.

## Delivery and storage

- `PUT /api/:client_id/live-activities/:activity_id` registers or replaces
  `{ pushToken, zoneID, environment }`. The client must already be registered
  through the bridge's existing pairing/registration flow. This uses the
  existing LAN trust model, not a new public authentication boundary.
- `DELETE` at the same URL removes only that client's registration. Explicit
  client unregister also removes its activities.
- `GET /api/:client_id/live-activities/capabilities` reports whether push is
  configured and which environment it accepts. A configured state or accepted
  registration does not prove Apple has accepted or displayed a push.
- Subscriptions live in `config/live-activities.json` relative to the process
  working directory, overridable with `LIVE_ACTIVITY_FILE`. Atomic writes use
  owner-only permissions. This contains sensitive device tokens and is ignored
  with the local config directory. Protect and exclude any custom path too.
- At most four activities per client and 128 overall are retained, for eight
  hours from first registration. Restarting the bridge preserves subscriptions
  and push timestamp ordering; reconnecting waits for fresh Roon room data.
- Metadata changes send promptly at priority 10. Progress and volume changes
  do not generate pushes. Freshness renewals use priority 5 at most every five
  minutes; significant seeks update the track's expected end time.
- Errors retry the latest state with exponential backoff from 5 seconds to
  5 minutes. Invalid/expired device tokens are removed. Credentials and tokens
  are excluded from the new delivery logs.
- Artwork is optional and small enough to fit the 4 KB APNs payload limit.
  Missing/oversized artwork does not block metadata delivery.
- A stopped or removed room ends the activity after a two-second transition
  grace period. A disconnected bridge stops freshness renewal. Cards expire
  near the expected track end, or within ten minutes for paused/unknown-length
  content, and show **Open app to refresh**.

Starting a new activity after stopping, dismissing it or reaching Apple's
activity lifetime limit still requires opening the phone app; this implements
update pushes, not push-to-start. Apple controls delivery and display timing,
and APNs requires an Internet connection. Local app submissions remain a
bounded fallback and use the time the room state was observed.

## Verification

Tests exercise signed JWTs and HTTP/2 requests against a local test server,
registration ownership, token rotation, retry/coalescing, restart persistence,
expiry, payload limits and disconnect behaviour. They do not contact Apple.

For a real-device check, configure a valid key, open House Remote once with
music playing, and confirm an `APNs` accepted-update log. Lock the phone and
allow several natural track changes without tapping the card or launching the
app. Compare both the Lock Screen and Watch Smart Stack with Roon. Repeat with
the app no longer running, then with a bridge restart. Check stale presentation
during a bridge/network interruption and recovery on fresh data. APNs acceptance
alone is not evidence that a device rendered the update.

References: [ActivityKit push updates](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)
and [APNs token authentication](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns).
