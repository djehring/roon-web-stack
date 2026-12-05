import Fastify from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clientManager } from "@service";
import { LiveActivityService } from "../service/live-activities/service";
import { registerLiveActivityRoutes } from "./live-activity-route";

jest.mock("@service", () => ({ clientManager: { get: jest.fn() } }));
jest.mock("@infrastructure", () => ({ roon: {}, logger: {} }));

test("registration requires an existing pairing and rejects disabled or malformed requests", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-route-"));
  const service = new LiveActivityService(path.join(dir, "subscriptions.json"), {
    environment: "sandbox",
    send: () => Promise.resolve({ status: 200 }),
    close: () => undefined,
  });
  await service.open();
  jest.mocked(clientManager.get).mockImplementation((id) => {
    if (!["phone", "other"].includes(id)) throw new Error("unpaired");
    return {} as never;
  });
  const app = Fastify();
  await registerLiveActivityRoutes(app, service);
  const body = { pushToken: "ab".repeat(32), zoneID: "office", environment: "sandbox" };
  try {
    expect((await app.inject("/unknown/live-activities/capabilities")).statusCode).toBe(403);
    expect((await app.inject("/phone/live-activities/capabilities")).json()).toEqual({
      version: 1,
      enabled: true,
      environment: "sandbox",
    });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/phone/live-activities/activity",
          payload: { ...body, pushToken: "bad" },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: "PUT", url: "/phone/live-activities/activity", payload: body })).statusCode
    ).toBe(200);
    expect((await app.inject({ method: "DELETE", url: "/other/live-activities/activity" })).statusCode).toBe(204);
    expect(service.count).toBe(1);
    expect((await app.inject({ method: "DELETE", url: "/phone/live-activities/activity" })).statusCode).toBe(204);
    expect(service.count).toBe(0);
    await service.close();
    expect(
      (await app.inject({ method: "PUT", url: "/phone/live-activities/activity", payload: body })).statusCode
    ).toBe(503);
  } finally {
    await service.close();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
