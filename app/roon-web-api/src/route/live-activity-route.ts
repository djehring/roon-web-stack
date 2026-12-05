import { FastifyInstance } from "fastify";
import { clientManager } from "@service";
import { liveActivityService } from "../service/live-activities";
import { LiveActivityService } from "../service/live-activities/service";

export async function registerLiveActivityRoutes(
  server: FastifyInstance,
  service: LiveActivityService = liveActivityService()
) {
  await server.register(
    (routes, _options, done) => {
      routes.addHook("preHandler", (request, reply, next) => {
        try {
          clientManager.get((request.params as { client_id: string }).client_id);
          next();
        } catch {
          return reply.status(403).send();
        }
      });
      routes.get("/capabilities", () => ({ version: 1, enabled: service.enabled, environment: service.environment }));
      routes.put<{ Params: { client_id: string; activity_id: string }; Body: unknown }>(
        "/:activity_id",
        { bodyLimit: 4096 },
        async (request) => {
          const { client_id, activity_id } = request.params;
          return service.register(client_id, activity_id, request.body);
        }
      );
      routes.delete<{ Params: { client_id: string; activity_id: string } }>("/:activity_id", async (request, reply) => {
        await service.remove(request.params.client_id, request.params.activity_id);
        return reply.status(204).send();
      });
      done();
    },
    { prefix: "/:client_id/live-activities" }
  );
}
