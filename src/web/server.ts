import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { HTTPException } from "hono/http-exception";
import { apiEnabled, config, meetPageEnabled } from "../config.js";
import { apiRoutes } from "../api/routes.js";
import { logger } from "../util/log.js";
import { meetRoutes, type MeetRouteDeps } from "./meet-routes.js";
import { page } from "./templates.js";

const log = logger("web");

export function createApp(deps: MeetRouteDeps): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; media-src 'self' https:; form-action 'self'; base-uri 'none'",
    );
  });

  app.get("/healthz", (c) => c.text("ok"));

  // Google Meet recording page; its routes run after the security-header middleware above.
  if (meetPageEnabled()) app.route("/meet", meetRoutes(deps));
  // The HTTP API (docs/api.md); also under the security headers above.
  if (apiEnabled()) app.route("/api/v1", apiRoutes(deps));

  app.notFound((c) => c.html(page.notFound(), 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    log.error("request failed", err);
    return c.text("Internal error", 500);
  });
  return app;
}

export function startWebServer(deps: MeetRouteDeps): void {
  const port = config().WEB_PORT;
  serve({ fetch: createApp(deps).fetch, port });
  log.info(`HTTP server listening on :${port}`);
}
