import { roon } from "@infrastructure";
import type { RoonApiBrowseOptions } from "@model";
import {
  applyQueueChanges,
  browseCinemaMusic,
  captureCinemaQueue,
  importCinemaMusic,
  performMusicAction,
  playLocatedCinemaTrack,
} from "./cinema-music";
import { CinemaMusicPath, validateMusicPath } from "./cinema-music-model";

jest.mock("@infrastructure", () => ({ roon: { browse: jest.fn(), load: jest.fn(), server: jest.fn() } }));

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture value");
  return value;
}

describe("Cinema music selections", () => {
  const path: CinemaMusicPath = {
    hierarchy: "albums",
    steps: [{ title: "Selected album", subtitle: "Artist", index: 0 }],
  };
  let count: number;
  let unsubscribe: jest.Mock;
  let settings: jest.Mock;
  const sessions = new Map<string, string>();
  const list = (level: string) => ({
    level: level === "root" ? 0 : level === "album" ? 1 : 2,
    title: level === "root" ? "Albums" : level === "album" ? "Selected album" : "1. Song",
    subtitle: "Artist",
    image_key: "cover",
    count: level === "root" ? 1 : level === "album" ? count + 1 : 3,
    ...(level.startsWith("track") ? { hint: "action_list" } : {}),
  });
  beforeEach(() => {
    count = 613;
    sessions.clear();
    unsubscribe = jest.fn();
    settings = jest.fn().mockResolvedValue(undefined);
    jest.mocked(roon.browse).mockImplementation((input) => {
      const options = input as RoonApiBrowseOptions;
      const level = !options.item_key ? "root" : options.item_key === "album" ? "album" : options.item_key;
      sessions.set(required(options.multi_session_key), level);
      return Promise.resolve({ action: "list", list: list(level) } as never);
    });
    jest.mocked(roon.load).mockImplementation((options) => {
      const level = required(sessions.get(required(options.multi_session_key)));
      const items =
        level === "root"
          ? [{ title: "Selected album", subtitle: "Artist", item_key: "album", hint: "list" }]
          : level === "album"
            ? [
                { title: "Play Album", item_key: "play-album", hint: "action_list" },
                ...Array.from({ length: count }, (_, index) => ({
                  title: `${index + 1}. Song`,
                  subtitle: "Artist",
                  image_key: "cover",
                  item_key: `track-${index}`,
                  hint: "action_list",
                })),
              ]
            : ["Play Now", "Queue", "Add Next"].map((title) => ({ title, hint: "action", item_key: title }));
      return Promise.resolve({
        list: list(level),
        offset: options.offset,
        items: items.slice(options.offset, required(options.offset) + required(options.count)),
      } as never);
    });
    jest.mocked(roon.server).mockResolvedValue({
      services: {
        RoonApiTransport: {
          zone_by_zone_id: () => ({
            display_name: "Living Room",
            queue_items_remaining: 250,
            now_playing: { three_line: { line1: "Song 0", line2: "Artist" } },
          }),
          change_settings: settings,
          subscribe_queue: (_zone: unknown, _limit: number, callback: (status: string, body: unknown) => void) => {
            callback("Subscribed", {
              items: Array.from({ length: 250 }, (_, index) => ({
                three_line: {
                  line1: `Song ${index}`,
                  line2: "Artist",
                  line3: "Album",
                },
                image_key: "cover",
                length: 180,
              })),
            });
            return { unsubscribe };
          },
        },
      },
    } as never);
  });

  test("history playback resolves fresh keys and executes only the requested action in its own session", async () => {
    await performMusicAction(path, "chosen-room", "Queue");
    const calls = jest.mocked(roon.browse).mock.calls.map(([input]) => input as RoonApiBrowseOptions);
    expect(calls.map((c) => c.item_key).filter(Boolean)).toEqual(["album", "play-album", "Queue"]);
    expect(new Set(calls.map((c) => c.multi_session_key)).size).toBe(1);
    expect(calls.every((c) => c.zone_or_output_id === "chosen-room")).toBe(true);
    await expect(performMusicAction(path, "chosen-room", "Delete")).rejects.toThrow("Unsupported");
  });

  test("Play Next uses Roon's Add Next action when that is the offered label", async () => {
    await performMusicAction(path, "chosen-room", "Play Next");
    const last = jest.mocked(roon.browse).mock.calls.at(-1)?.[0] as RoonApiBrowseOptions;
    expect(last.item_key).toBe("Add Next");
    expect(last.zone_or_output_id).toBe("chosen-room");
  });

  test("imports all pages, preserves repeated recordings and never executes playback", async () => {
    const tracks = await importCinemaMusic(path);
    expect(tracks).toHaveLength(613);
    expect(new Set(tracks.map((track) => track.entryId)).size).toBe(613);
    expect(tracks[612]).toMatchObject({
      artist: "Artist",
      track: "Song",
      album: "Selected album",
      matchPolicy: "exact",
      imageKey: "cover",
    });
    expect(tracks[612].roonPath?.steps[1].index).toBe(613);
    expect(roon.browse).toHaveBeenCalledTimes(2);
    expect(roon.load).toHaveBeenCalledTimes(8);
    expect(roon.server).not.toHaveBeenCalled();
  });

  test("browsing omits command rows and rejects a saved path to an action", async () => {
    const page = await browseCinemaMusic(path);
    expect(page.kind).toBe("album");
    expect(page.items).toHaveLength(613);
    expect(page.items[0].title).toBe("1. Song");
    const unsafe = { ...path, steps: [...path.steps, { title: "Play Album", index: 0 }] };
    await expect(importCinemaMusic(unsafe)).rejects.toThrow("Choose an album");
    expect(
      jest
        .mocked(roon.browse)
        .mock.calls.some(([options]) => (options as RoonApiBrowseOptions).item_key === "play-album")
    ).toBe(false);
  });

  test("rejects incomplete and oversized imports without returning a truncated queue", async () => {
    const original = required(jest.mocked(roon.load).getMockImplementation());
    jest
      .mocked(roon.load)
      .mockImplementation(async (options) =>
        options.offset === 100 ? ({ list: list("album"), offset: 100, items: [] } as never) : original(options)
      );
    await expect(importCinemaMusic(path)).rejects.toThrow("changed while loading");
    jest.mocked(roon.load).mockImplementation(original);
    count = 1001;
    await expect(importCinemaMusic(path)).rejects.toThrow("1000 tracks");
  });

  test("fails closed if a source changed and replays only an explicitly selected occurrence", async () => {
    await expect(importCinemaMusic({ ...path, steps: [{ title: "Replaced album", index: 0 }] })).rejects.toThrow(
      "unavailable"
    );
    const trackPath = {
      ...path,
      steps: [...path.steps, { title: "1. Song", subtitle: "Artist", imageKey: "cover", index: 1 }],
    };
    await playLocatedCinemaTrack(trackPath, "living", true);
    expect(roon.browse).toHaveBeenLastCalledWith(expect.objectContaining({ item_key: "Play Now" }));
    expect(settings).toHaveBeenCalledWith(expect.anything(), { shuffle: false });
    await playLocatedCinemaTrack(trackPath, "living", false);
    expect(roon.browse).toHaveBeenLastCalledWith(expect.objectContaining({ item_key: "Queue" }));
    expect(
      jest
        .mocked(roon.browse)
        .mock.calls.some(([options]) => (options as RoonApiBrowseOptions).item_key === "Play From Here")
    ).toBe(false);
  });

  test("captures queues beyond the normal 150-row display and releases its subscription", async () => {
    const snapshot = await captureCinemaQueue("living");
    expect(snapshot.tracks).toHaveLength(250);
    expect(snapshot.includesCurrent).toBe(true);
    expect(snapshot.tracks[0]).toMatchObject({ durationSeconds: 180, imageKey: "cover", matchPolicy: "exact" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(settings).not.toHaveBeenCalled();
    expect(roon.browse).not.toHaveBeenCalled();
  });

  test("unwraps the extra recording page returned by Roon search without running its actions", async () => {
    const load = required(jest.mocked(roon.load).getMockImplementation());
    jest.mocked(roon.load).mockImplementation(async (options) => {
      if (sessions.get(required(options.multi_session_key)) === "track-0")
        return {
          offset: 0,
          list: { ...list("track-0"), hint: undefined, count: 1 },
          items: [{ title: "1. Song", subtitle: "Artist", item_key: "recording", hint: "action_list" }],
        } as never;
      return load(options);
    });
    const browse = required(jest.mocked(roon.browse).getMockImplementation());
    jest.mocked(roon.browse).mockImplementation(async (options) => {
      const result = await browse(options);
      if ((options as RoonApiBrowseOptions).item_key === "track-0") {
        result.list = { ...list("track-0"), hint: undefined, count: 1 } as never;
      } else if ((options as RoonApiBrowseOptions).item_key === "recording") {
        result.list = list("track-0") as never;
      }
      return result;
    });
    const tracks = await importCinemaMusic({ ...path, steps: [...path.steps, { title: "1. Song", index: 1 }] });
    expect(tracks).toHaveLength(1);
    expect(tracks[0].roonPath?.steps).toHaveLength(3);
    expect(
      jest.mocked(roon.browse).mock.calls.some(([options]) => (options as RoonApiBrowseOptions).item_key === "Play Now")
    ).toBe(false);
  });

  test("rejects an incomplete queue and still releases its temporary subscription", async () => {
    const core = await roon.server();
    jest
      .spyOn(core.services.RoonApiTransport, "zone_by_zone_id")
      .mockReturnValue({ queue_items_remaining: 400 } as never);
    await expect(captureCinemaQueue("living")).rejects.toThrow("250 of 400");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  describe("Play From Here", () => {
    const trackPath: CinemaMusicPath = {
      ...path,
      steps: [...path.steps, { title: "2. Song", subtitle: "Artist", imageKey: "cover", index: 2 }],
    };
    const entry = (id: number, line1 = "Song") =>
      ({ queue_item_id: id, three_line: { line1, line2: "Artist", line3: "Album" } }) as never;
    let queueCallback: ((status: string, body: unknown) => void) | undefined;
    let playFromHere: jest.Mock;
    let shuffle: boolean;
    let added: unknown[];

    beforeEach(() => {
      count = 3;
      shuffle = false;
      // Every album row is titled "Song", so only its position identifies it.
      added = [entry(10), entry(11), entry(12)];
      playFromHere = jest.fn().mockResolvedValue({});
      jest.mocked(roon.server).mockResolvedValue({
        services: {
          RoonApiTransport: {
            zone_by_zone_id: () => ({ zone_id: "living", settings: { shuffle } }),
            play_from_here: playFromHere,
            subscribe_queue: (_zone: unknown, _limit: number, callback: (status: string, body: unknown) => void) => {
              queueCallback = callback;
              // The room was already playing this song: its old entry must not be chosen.
              callback("Subscribed", { items: [entry(1), entry(2, "Other")] });
              return { unsubscribe };
            },
          },
        },
      } as never);
      const browse = required(jest.mocked(roon.browse).getMockImplementation());
      jest.mocked(roon.browse).mockImplementation(async (options) => {
        const result = await browse(options);
        if ((options as RoonApiBrowseOptions).item_key === "Play Now") {
          queueCallback?.("Changed", {
            changes: [
              { operation: "remove", index: 0, count: 2 },
              { operation: "insert", index: 0, items: added },
            ],
          });
        }
        return result;
      });
    });

    test("plays the album, then jumps to the chosen track among the entries it added", async () => {
      await performMusicAction(trackPath, "living", "Play From Here");
      const keys = jest.mocked(roon.browse).mock.calls.map(([input]) => (input as RoonApiBrowseOptions).item_key);
      expect(keys.filter((key) => ["play-album", "Play Now", "track-1"].includes(key ?? ""))).toEqual([
        "track-1",
        "play-album",
        "Play Now",
      ]);
      expect(playFromHere).toHaveBeenCalledWith(expect.objectContaining({ zone_id: "living" }), "11");
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    test("finds the track's only copy when shuffle reorders the album", async () => {
      shuffle = true;
      const middle = { ...path, steps: [...path.steps, { title: "2. Middle", index: 2 }] };
      const load = required(jest.mocked(roon.load).getMockImplementation());
      jest.mocked(roon.load).mockImplementation(async (options) => {
        const page = await load(options);
        page.items = page.items.map((item) =>
          item.item_key === "track-1"
            ? { ...item, title: "2. Middle", subtitle: undefined, image_key: undefined }
            : item
        );
        return page;
      });
      added = [entry(20), entry(21, "Middle"), entry(22)].reverse();
      await performMusicAction(middle, "living", "Play From Here");
      expect(playFromHere).toHaveBeenCalledWith(expect.anything(), "21");
    });

    test("is offered only for an album's tracks, and an album alone cannot use it", async () => {
      expect((await browseCinemaMusic(trackPath)).playsFromHere).toBe(true);
      expect((await browseCinemaMusic(path)).playsFromHere).toBeUndefined();
      await expect(performMusicAction(path, "living", "Play From Here")).rejects.toThrow("track on an album");
      expect(
        jest.mocked(roon.browse).mock.calls.some(([input]) => (input as RoonApiBrowseOptions).item_key === "Play Now")
      ).toBe(false);
      expect(playFromHere).not.toHaveBeenCalled();
    });

    test("inserted queue entries keep the entries after them", () => {
      expect(
        applyQueueChanges(
          [entry(1), entry(2)],
          [
            { operation: "insert", index: 1, items: [entry(3)] },
            { operation: "remove", index: 0, count: 1 },
          ]
        ).map((item) => item.queue_item_id)
      ).toEqual([3, 2]);
    });
  });

  test("validates persisted routes without accepting arbitrary hierarchies or indices", () => {
    expect(validateMusicPath(path)).toEqual(path);
    expect(() => validateMusicPath({ hierarchy: "action", steps: [] })).toThrow();
    expect(() => validateMusicPath({ ...path, steps: [{ title: "Album", index: -1 }] })).toThrow();
  });
});

describe("Roon search that answers inconsistently", () => {
  const path: CinemaMusicPath = {
    hierarchy: "search",
    query: "Hotel California Eagles",
    steps: [
      { title: "Albums", index: 1 },
      { title: "Hotel California", subtitle: "Eagles", index: 0 },
    ],
  };
  const groups = [
    { title: "Hotel California", subtitle: "Eagles", item_key: "top", hint: "list" },
    { title: "Albums", subtitle: "2 Results", item_key: "albums", hint: "list" },
    { title: "Tracks", subtitle: "9 Results", item_key: "tracks", hint: "list" },
  ];
  const pages: Record<string, { title: string; subtitle?: string; item_key: string; hint: string }[]> = {
    albums: [{ title: "Hotel California", subtitle: "Eagles", item_key: "album", hint: "list" }],
    album: [
      { title: "Play Album", item_key: "play-album", hint: "action_list" },
      { title: "1. Hotel California", subtitle: "Eagles", item_key: "track", hint: "action_list" },
    ],
  };
  let emptySearches: number;
  let searches: number;
  const sessions = new Map<string, string>();

  beforeEach(() => {
    searches = 0;
    sessions.clear();
    jest.mocked(roon.browse).mockImplementation((input) => {
      const options = input as RoonApiBrowseOptions;
      let level = options.item_key ?? "root";
      if (!options.item_key) level = ++searches <= emptySearches ? "empty" : "root";
      sessions.set(required(options.multi_session_key), level);
      const count = level === "root" ? groups.length : level === "empty" ? 1 : pages[level].length;
      return Promise.resolve({ action: "list", list: { level: 0, title: level, count } } as never);
    });
    jest.mocked(roon.load).mockImplementation((options) => {
      const level = required(sessions.get(required(options.multi_session_key)));
      const items =
        level === "root" ? groups : level === "empty" ? [{ title: "No Results", item_key: "none" }] : pages[level];
      return Promise.resolve({ list: { level: 0, title: level, count: items.length }, offset: 0, items } as never);
    });
  });

  test("searches again when Roon briefly finds nothing", async () => {
    emptySearches = 2;
    const tracks = await importCinemaMusic(path, "room");
    expect(tracks.map((track) => track.track)).toEqual(["Hotel California"]);
    expect(searches).toBe(3);
  });

  test("still reports music that stays missing", async () => {
    emptySearches = 99;
    await expect(importCinemaMusic(path, "room")).rejects.toThrow("“Albums” has changed or is unavailable");
    expect(searches).toBe(4);
  });

  test("retries a search with no steps until it lists something", async () => {
    emptySearches = 1;
    const page = await browseCinemaMusic({ ...path, steps: [] });
    expect(page.items.map((item) => item.title)).toEqual(["Hotel California", "Albums", "Tracks"]);
    expect(searches).toBe(2);
  });

  test("does not retry browsing outside search", async () => {
    emptySearches = 99;
    await expect(
      importCinemaMusic({ hierarchy: "albums", steps: [{ title: "Hotel California", index: 0 }] })
    ).rejects.toThrow("has changed or is unavailable");
    expect(searches).toBe(1);
  });
});
