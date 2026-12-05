import { FastifyInstance, FastifyPluginAsync, FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { fastifyPlugin } from "fastify-plugin";
import { FastifySSEPlugin } from "fastify-sse-v2";
import { fastifyMultipart } from "@fastify/multipart";
import { extension_version, logger, roon } from "@infrastructure";
import {
  AlbumRecognition,
  Client,
  ClientRoonApiBrowseLoadOptions,
  ClientRoonApiBrowseOptions,
  Command,
  RoonImageFormat,
  RoonImageScale,
} from "@model";
import { clientManager, InvalidPairingPinError, openaiKeyStore } from "@service";
import {
  fetchTrackStory,
  fetchTrackSuggestions,
  isMissingOpenAIKeyError,
  recognizeAlbumFromImage,
  streamTrackStory,
  transcribeAudio,
} from "../ai-service/chatgpt";
import { interpretMusicRequest } from "../ai-service/music-request";
import { Track, TrackStory } from "../ai-service/types/track";
import { liveActivityService } from "../service/live-activities";
import { rankRecognizedAlbums } from "../service/recognized-album-ranking";
import { playItemByKey, searchAlbumsInLibrary } from "../service/roon-utils";
import {
  analyzeUnmatchedTracks,
  cleanupOldUnmatchedTracksData,
  getLatestUnmatchedTracks,
} from "../service/unmatched-tracks-analyzer";
import { registerDiscoveryRoutes } from "./discovery-route";
import { registerHistoryRoutes } from "./history-route";
import { registerLiveActivityRoutes } from "./live-activity-route";
import { registerTimeCapsuleRoutes } from "./time-capsule-route";

interface ClientIdParam {
  client_id: string;
}

interface AISearchParam {
  client_id: string;
  query: string;
}

interface PlayTracksParam {
  cinema?: boolean;
  zoneId: string;
  tracks: Track[];
}

interface ImageQuery {
  height: string;
  width: string;
  scale: string;
  format: string;
  image_key: string;
}

interface TranscriptionRequest {
  audio: Buffer;
}

interface SearchAlbumsBody {
  zoneId: string;
  query: string;
}

interface PlayItemBody {
  zoneId: string;
  item_key: string;
  actionTitle: string;
}

interface RecognizeAlbumBody {
  image?: string;
  mimeType?: string;
  textHint?: string;
  zoneId: string;
}

interface PairBody {
  pin?: string;
}

const apiRoute: FastifyPluginAsync = async (server: FastifyInstance): Promise<void> => {
  await server.register(FastifySSEPlugin);
  await server.register(fastifyMultipart as FastifyPluginCallback);
  await registerTimeCapsuleRoutes(server);
  registerDiscoveryRoutes(server);
  await registerHistoryRoutes(server);
  await registerLiveActivityRoutes(server);
  server.get("/version", (_: FastifyRequest, reply: FastifyReply) => {
    return reply.status(204).header("x-roon-web-stack-version", extension_version).send();
  });
  server.post<{ Params: { previous_client_id?: string } }>("/register/:previous_client_id?", (req, reply) => {
    const previous_client_id = req.params.previous_client_id;
    const client_id = clientManager.register(previous_client_id);
    const location = `/api/${client_id}`;
    return reply.status(201).header("location", location).send();
  });
  server.post<{ Body: PairBody }>("/pair", (req, reply) => {
    try {
      const client_id = clientManager.pair(req.body.pin ?? "");
      const location = `/api/${client_id}`;
      return reply.status(201).header("location", location).send();
    } catch (err: unknown) {
      if (err instanceof InvalidPairingPinError) {
        return reply.status(403).send();
      }
      throw err;
    }
  });
  server.get("/pairing", (_req, reply) => {
    return reply.status(200).send({ pin: clientManager.pairingPin() });
  });
  server.post("/pairing", (_req, reply) => {
    return reply.status(200).send({ pin: clientManager.rotatePairingPin() });
  });
  server.get("/openai-key", (_req, reply) => {
    return reply.status(200).send({ apiKey: openaiKeyStore.read() });
  });
  server.put<{ Body: { apiKey?: string } }>("/openai-key", (req, reply) => {
    openaiKeyStore.save(req.body.apiKey ?? "");
    return reply.status(204).send();
  });
  server.post<{ Params: ClientIdParam }>("/:client_id/unregister", async (req, reply) => {
    const client_id = req.params.client_id;
    await liveActivityService().remove(client_id);
    clientManager.unregister(client_id);
    return reply.status(204).send();
  });
  server.post<{ Params: AISearchParam; Body: string }>("/:client_id/aisearch", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (client) {
      logger.debug({ client }, "Received AI search request");
      const query = req.body;
      try {
        const tracks = await fetchTrackSuggestions(query);
        return await reply.status(200).send(tracks);
      } catch (error: unknown) {
        if (isMissingOpenAIKeyError(error)) {
          return await reply.status(503).send({ error: error.message });
        }
        logger.error(error, "Error fetching track suggestions.");
        return await reply.status(500).send({ error: "Error fetching track suggestions." });
      }
    } else {
      return badRequestReply;
    }
  });
  server.post<{ Params: ClientIdParam; Body: { text?: string; rooms?: string[] } }>(
    "/:client_id/music-request",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (!client) {
        return badRequestReply;
      }
      const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
      const rooms = Array.isArray(req.body.rooms) ? req.body.rooms.filter((room) => typeof room === "string") : [];
      if (!text) {
        return reply.status(400).send({ error: "Say what to play." });
      }
      try {
        return await reply.status(200).send(await interpretMusicRequest(text, rooms));
      } catch (error: unknown) {
        if (isMissingOpenAIKeyError(error)) {
          return await reply.status(503).send({ error: error.message });
        }
        logger.error(error, "Error interpreting music request.");
        return reply.status(500).send({ error: "Error interpreting music request." });
      }
    }
  );
  server.post<{ Params: { client_id: string }; Body: Track }>("/:client_id/trackstory", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (client) {
      const track = req.body;

      if (!track.artist || !track.track) {
        return reply.status(400).send({ error: "Both artist and track must be provided." });
      }

      const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");
      if (wantsStream) {
        try {
          reply.header("x-accel-buffering", "no");
          for await (const event of streamTrackStory(track)) {
            reply.sse({
              event: event.type,
              data: JSON.stringify(event),
            });
          }
          reply.sseContext.source.end();
          return await reply;
        } catch (error: unknown) {
          if (isMissingOpenAIKeyError(error) && !reply.sent) {
            return await reply.status(503).send({ error: error.message });
          }
          logger.error(error, "Error streaming track story.");
          if (!reply.sent) {
            return reply.status(500).send({ error: "Error fetching track story." });
          }
          reply.sse({
            event: "error",
            data: JSON.stringify({ type: "error", error: "Error fetching track story." }),
          });
          reply.sseContext.source.end();
          return reply;
        }
      }

      try {
        const story: TrackStory = await fetchTrackStory(track);
        return await reply.status(200).send(story);
      } catch (error: unknown) {
        if (isMissingOpenAIKeyError(error)) {
          return await reply.status(503).send({ error: error.message });
        }
        logger.error(error, "Error fetching track story.");
        return reply.status(500).send({ error: "Error fetching track story." });
      }
    } else {
      return badRequestReply;
    }
  });
  server.post<{ Params: ClientIdParam; Body: PlayTracksParam }>("/:client_id/play-tracks", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (client) {
      const { zoneId, tracks } = req.body;
      if (req.body.cinema && tracks.length) {
        const core = await roon.server();
        const zone = core.services.RoonApiTransport.zone_by_zone_id(zoneId);
        if (!zone) return reply.status(400).send({ error: "Choose an available room." });
        await core.services.RoonApiTransport.change_settings(zone, { shuffle: false });
      }
      const unfoundTracks = (await client.playTracks(zoneId, tracks)) as Track[];
      return reply.status(200).send(unfoundTracks);
    } else {
      return badRequestReply;
    }
  });
  server.post<{ Params: ClientIdParam; Body: Command }>("/:client_id/command", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (client) {
      const command_id = client.command(req.body);
      return reply.status(202).send({
        command_id,
      });
    } else {
      return badRequestReply;
    }
  });
  server.post<{ Params: ClientIdParam; Body: ClientRoonApiBrowseOptions }>("/:client_id/browse", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (client) {
      logger.debug("Client id: ", req.params.client_id);
      const browseResponse = await client.browse(req.body);
      return reply.status(200).send(browseResponse);
    } else {
      return badRequestReply;
    }
  });
  server.post<{ Params: ClientIdParam; Body: ClientRoonApiBrowseLoadOptions }>(
    "/:client_id/load",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (client) {
        const loadResponse = await client.load(req.body);
        return reply.status(200).send(loadResponse);
      } else {
        return badRequestReply;
      }
    }
  );
  server.get<{ Params: ClientIdParam }>("/:client_id/events", (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply, { revive: true });
    if (client) {
      reply = reply.header("x-accel-buffering", "no");
      const events = client.events();
      const sub = events.subscribe({
        next: (message) => {
          reply.sse({
            event: message.event,
            data: JSON.stringify(message.data),
          });
        },
        complete: () => {
          reply.sseContext.source.end();
          sub.unsubscribe();
        },
      });
      req.socket.on("close", () => {
        sub.unsubscribe();
      });
    } else {
      return badRequestReply;
    }
  });
  server.get<{ Querystring: ImageQuery }>("/image", async (req, reply) => {
    const { image_key, width, height, scale, format } = req.query;
    if (!image_key) {
      return reply.status(400).send();
    }
    let widthOption: number | undefined = undefined;
    let heightOption: number | undefined = undefined;
    let scaleOption: RoonImageScale | undefined = undefined;
    let formatOption: RoonImageFormat | undefined = undefined;
    if (width) {
      const parsedWidth = parseInt(width, 10);
      if (isNaN(parsedWidth)) {
        return reply.status(400).send();
      } else {
        widthOption = parsedWidth;
      }
    }
    if (height) {
      const parsedHeight = parseInt(height, 10);
      if (isNaN(parsedHeight)) {
        return reply.status(400).send();
      } else {
        heightOption = parsedHeight;
      }
    }
    if (scale === "fit" || scale === "fill" || scale === "stretch") {
      scaleOption = scale;
    }
    if (scaleOption && !(heightOption && widthOption)) {
      return reply.status(400).send();
    }
    if (format === "jpeg") {
      formatOption = "image/jpeg";
    } else if (format === "png") {
      formatOption = "image/png";
    }
    try {
      const { content_type, image } = await roon.getImage(image_key, {
        format: formatOption,
        height: heightOption,
        scale: scaleOption,
        width: widthOption,
      });
      return await reply
        .status(200)
        .header("cache-control", "public, max-age=86400, immutable")
        .header("age", "0")
        .header("content-type", content_type)
        .send(image);
    } catch (err) {
      if (err === "NotFound") {
        return reply.status(404).header("cache-control", "public, max-age=86400, immutable").header("age", "0").send();
      } else {
        logger.error(err, "image can't be fetched from roon");
        return reply.status(500).send();
      }
    }
  });

  server.post<{ Params: { client_id: string }; Body: TranscriptionRequest }>(
    "/:client_id/transcribe",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (!client) {
        return badRequestReply;
      }
      try {
        // Multipart parsing
        const parts = await req.file();
        if (!parts || parts.fieldname !== "audio") {
          // eslint-disable-next-line @typescript-eslint/return-await
          return reply.status(400).send({ error: "Expected 'audio' field" });
        }
        const buffer = await parts.toBuffer();
        const text = await transcribeAudio(buffer);
        // eslint-disable-next-line @typescript-eslint/return-await
        return reply.status(200).send({ text });
      } catch (error) {
        if (isMissingOpenAIKeyError(error)) {
          return reply.status(503).send({ error: error.message });
        }
        logger.error(error, "Error processing audio file");
        return reply.status(500).send({ error: "Error processing audio file" });
      }
    }
  );

  // Endpoint to get unmatched tracks analysis
  server.get<{ Params: { client_id: string } }>("/:client_id/unmatched-tracks/analysis", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (!client) {
      return badRequestReply;
    }

    try {
      const analysis = await analyzeUnmatchedTracks();
      return await reply.status(200).send(analysis);
    } catch (error) {
      logger.error(`Error getting unmatched tracks analysis: ${JSON.stringify(error)}`);
      return await reply.status(500).send({ error: "Failed to analyze unmatched tracks" });
    }
  });

  // Endpoint to get the latest unmatched tracks data
  server.get<{ Params: { client_id: string } }>("/:client_id/unmatched-tracks/latest", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (!client) {
      return badRequestReply;
    }

    try {
      const latestData = await getLatestUnmatchedTracks();
      if (!latestData) {
        return await reply.status(404).send({ error: "No unmatched tracks data found" });
      }
      return await reply.status(200).send(latestData);
    } catch (error) {
      logger.error(`Error getting latest unmatched tracks: ${JSON.stringify(error)}`);
      return await reply.status(500).send({ error: "Failed to get latest unmatched tracks" });
    }
  });

  // Endpoint to clean up old unmatched tracks data
  server.post<{ Params: { client_id: string }; Body: { keepCount?: number } }>(
    "/:client_id/unmatched-tracks/cleanup",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (!client) {
        return badRequestReply;
      }

      try {
        const keepCount = req.body.keepCount ?? 10;
        await cleanupOldUnmatchedTracksData(keepCount);
        return await reply.status(200).send({
          success: true,
          message: `Cleaned up old unmatched tracks data, keeping ${keepCount} most recent files`,
        });
      } catch (error) {
        logger.error(`Error cleaning up unmatched tracks data: ${JSON.stringify(error)}`);
        return await reply.status(500).send({ error: "Failed to clean up unmatched tracks data" });
      }
    }
  );

  // Library search-albums endpoint for Gramophone share feature
  server.post<{ Params: ClientIdParam; Body: SearchAlbumsBody }>(
    "/:client_id/library/search-albums",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (!client) {
        return badRequestReply;
      }

      const { zoneId, query } = req.body;
      if (!zoneId || !query) {
        return reply.status(400).send({ error: "zoneId and query are required" });
      }

      try {
        const items = await searchAlbumsInLibrary(req.params.client_id, zoneId, query);
        return await reply.status(200).send({ items });
      } catch (error) {
        logger.error(`Error searching albums: ${JSON.stringify(error)}`);
        return await reply.status(500).send({ error: "Failed to search albums" });
      }
    }
  );

  // Library play-item endpoint for Gramophone share feature
  server.post<{ Params: ClientIdParam; Body: PlayItemBody }>("/:client_id/library/play-item", async (req, reply) => {
    const { client, badRequestReply } = getClient(req, reply);
    if (!client) {
      return badRequestReply;
    }

    const { zoneId, item_key, actionTitle } = req.body;
    if (!zoneId || !item_key || !actionTitle) {
      return reply.status(400).send({ error: "zoneId, item_key, and actionTitle are required" });
    }

    try {
      await playItemByKey(req.params.client_id, zoneId, item_key, actionTitle);
      return await reply.status(204).send();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error(`Error playing item: ${message}`);
      return await reply.status(500).send({ error: message });
    }
  });

  // Album recognition endpoint for image-based album identification
  server.post<{ Params: ClientIdParam; Body: RecognizeAlbumBody }>(
    "/:client_id/recognize-album",
    async (req, reply) => {
      const { client, badRequestReply } = getClient(req, reply);
      if (!client) {
        return badRequestReply;
      }

      const { image, mimeType, textHint, zoneId } = req.body;

      // Must have either image or textHint
      if (!image && !textHint) {
        return reply.status(400).send({ error: "Either image or textHint is required" });
      }

      if (!zoneId) {
        return reply.status(400).send({ error: "zoneId is required" });
      }

      try {
        let recognition: AlbumRecognition | undefined;
        let searchQuery: string | undefined;

        if (image && mimeType) {
          // Use OpenAI Vision to recognize the album
          recognition = await recognizeAlbumFromImage(image, mimeType, textHint);
          // Build search query from recognition result
          if (recognition.albumTitle !== "Unknown" && recognition.artistName !== "Unknown") {
            searchQuery = `${recognition.artistName} ${recognition.albumTitle}`;
          } else if (recognition.albumTitle !== "Unknown") {
            searchQuery = recognition.albumTitle;
          } else if (recognition.artistName !== "Unknown") {
            searchQuery = recognition.artistName;
          } else if (textHint) {
            // Fall back to text hint if recognition failed
            searchQuery = textHint;
          }
        } else if (textHint) {
          // Text-only search
          searchQuery = textHint;
        }

        // If no valid search query could be determined, return empty results
        if (!searchQuery) {
          return await reply.status(200).send({
            recognition,
            libraryResults: [],
          });
        }

        // Search the Roon library, then put the album that best fits the cover
        // first: Roon's own order favours any album sharing a word with the query.
        const libraryResults = rankRecognizedAlbums(
          await searchAlbumsInLibrary(req.params.client_id, zoneId, searchQuery),
          recognition
        );

        return await reply.status(200).send({
          recognition,
          libraryResults,
        });
      } catch (error) {
        if (isMissingOpenAIKeyError(error)) {
          return await reply.status(503).send({
            error: error.message,
          });
        }
        logger.error(`Error recognizing album: ${JSON.stringify(error)}`);
        return await reply.status(500).send({ error: "Failed to recognize album" });
      }
    }
  );
};

const getClient = (
  req: FastifyRequest<{ Params: ClientIdParam }>,
  res: FastifyReply,
  options: { revive?: boolean } = {}
): {
  client?: Client;
  badRequestReply?: FastifyReply;
} => {
  try {
    const client_id = req.params.client_id;
    logger.debug({ client_id }, "Received request");
    try {
      return {
        client: clientManager.get(client_id),
      };
    } catch (err) {
      if (!options.revive || !(err instanceof Error) || !err.message.includes("is not a registered client_id")) {
        throw err;
      }
      clientManager.register(client_id);
      return {
        client: clientManager.get(client_id),
      };
    }
  } catch (err) {
    if (err instanceof Error) {
      logger.warn(err.message);
    }
    return {
      badRequestReply: res.status(403).send(),
    };
  }
};

export default fastifyPlugin<{ prefix: string }>(
  async (app) => {
    return app.register(apiRoute, {
      prefix: "/api",
    });
  },
  { name: "api-route" }
);
