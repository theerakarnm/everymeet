import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { HTTPException } from "hono/http-exception";
import { apiEnabled, config } from "../config.js";
import { apiRoutes } from "../api/routes.js";
import type { StartMeet } from "../meet/session.js";
import { logger } from "../util/log.js";

const log = logger("web");

export function createApp(deps: { startMeet: StartMeet }): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'none'");
  });

  app.get("/healthz", (c) => c.text("ok"));

  // The HTTP API (docs/api.md); its routes run after the security-header middleware above.
  if (apiEnabled()) app.route("/api/v1", apiRoutes(deps));

  app.notFound((c) => c.text("Not found", 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    log.error("request failed", err);
    return c.text("Internal error", 500);
  });
  return app;
}

export function startWebServer(deps: { startMeet: StartMeet }): void {
  const port = config().WEB_PORT;
  serve({ fetch: createApp(deps).fetch, port });
  log.info(`HTTP server listening on :${port}`);
}
