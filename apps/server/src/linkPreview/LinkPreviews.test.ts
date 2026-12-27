import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as LinkPreviews from "./LinkPreviews.ts";

const page = (head: string) => `<!doctype html><html><head>${head}</head><body></body></html>`;

/** Serves the routes on 127.0.0.1, the only private host the previews under test may reach. */
const serve = Effect.fn(function* (
  routes: Readonly<Record<string, (origin: string) => HttpServerResponse.HttpServerResponse>>,
) {
  const server = yield* HttpServer.HttpServer;
  const port = new URL(HttpServer.formatAddress(server.address)).port;
  const origin = `http://127.0.0.1:${port}`;
  const requests: Array<{ readonly path: string; readonly headers: Record<string, unknown> }> = [];
  yield* HttpRouter.serve(
    HttpRouter.add(
      "GET",
      "*",
      Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
        requests.push({ path: request.url, headers: { ...request.headers } });
        return routes[request.url]?.(origin) ?? HttpServerResponse.empty({ status: 404 });
      }),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const previews = yield* LinkPreviews.make(["127.0.0.1"]);
  return {
    origin,
    port,
    requests,
    get: (url: string) => previews.get({ url: url.startsWith("/") ? `${origin}${url}` : url }),
    refusal: (url: string) =>
      previews.get({ url: url.startsWith("/") ? `${origin}${url}` : url }).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      ),
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, HttpServer.HttpServer | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));

describe("LinkPreviews", () => {
  it.effect("reads a page's head once, sending no login or trace headers", () =>
    run(
      Effect.gen(function* () {
        const { get, origin, port, requests } = yield* serve({
          "/article": () =>
            HttpServerResponse.html(
              page(`
                <!-- <meta property="og:title" content="Commented out"> -->
                <script>var tag = '<meta property="og:title" content="From a script">';</script>
                <title>Plain title</title>
                <meta content="Fish &amp; chips&#x200B; > peas" property="og:title">
                <meta name='description' content='Plain
                  description'>
                <meta property="og:site_name" content="Garden News">
                <meta property="og:image" content="https://images.example/fish.jpg">
              `) + `<meta property="og:image" content="https://images.example/late.jpg">`,
            ),
        });
        const preview = {
          title: "Fish & chips > peas",
          description: "Plain description",
          siteName: "Garden News",
          imageUrl: "https://images.example/fish.jpg",
        };
        expect(yield* get(`http://fire:secret@127.0.0.1:${port}/article#comments`)).toEqual(
          preview,
        );
        expect(yield* get(`${origin}/article`)).toEqual(preview);
        expect(requests).toHaveLength(1);
        for (const header of ["authorization", "cookie", "traceparent", "b3"]) {
          expect(requests[0]!.headers).not.toHaveProperty(header);
        }
      }),
    ),
  );

  it.effect("never requests a private address, given directly or through a redirect", () =>
    run(
      Effect.gen(function* () {
        const { port, refusal, requests } = yield* serve({
          "/to-localhost": (origin) =>
            HttpServerResponse.redirect(`${origin.replace("127.0.0.1", "localhost")}/secret`),
          "/to-metadata": () => HttpServerResponse.redirect("http://169.254.169.254/latest/"),
          "/to-file": () => HttpServerResponse.redirect("file:///etc/passwd"),
          "/secret": () => HttpServerResponse.html(page("<title>Secret</title>")),
        });
        for (const url of [
          `http://localhost:${port}/secret`,
          `http://[::1]:${port}/secret`,
          `http://[::ffff:127.0.0.1]:${port}/secret`,
          "http://10.0.0.1/",
          "http://224.0.0.1/",
          "http://167772161/",
          "/to-localhost",
          "/to-metadata",
          "/to-file",
        ]) {
          expect([url, yield* refusal(url)]).toEqual([url, "address-refused"]);
        }
        expect(requests.map(({ path }) => path)).not.toContain("/secret");
      }),
    ),
  );

  it.effect("follows at most three redirects", () =>
    run(
      Effect.gen(function* () {
        const { get, refusal } = yield* serve({
          "/4": () => HttpServerResponse.redirect("/3"),
          "/3": () => HttpServerResponse.redirect("/2"),
          "/2": () => HttpServerResponse.redirect("/1"),
          "/1": () => HttpServerResponse.redirect("/page"),
          "/page": () => HttpServerResponse.html(page("<title>Arrived</title>")),
        });
        expect((yield* get("/3")).title).toBe("Arrived");
        expect(yield* refusal("/4")).toBe("too-many-redirects");
      }),
    ),
  );

  it.effect("stops reading a body at 512 KB", () =>
    run(
      Effect.gen(function* () {
        const filler = new Uint8Array(64 * 1024).fill(32);
        const text = (value: string) => new TextEncoder().encode(value);
        const { get } = yield* serve({
          // Never ends, so this only settles if the reader stops by itself.
          "/endless": () =>
            HttpServerResponse.stream(
              Stream.concat(
                Stream.make(
                  text("<head><title>Early</title>"),
                  ...Array.from({ length: 8 }, () => filler),
                  text('<meta property="og:site_name" content="Late">'),
                ),
                Stream.forever(Stream.make(filler)),
              ),
              { contentType: "text/html" },
            ),
        });
        const preview = yield* get("/endless");
        expect([preview.title, preview.siteName]).toEqual(["Early", null]);
      }),
    ),
  );

  it.effect("reads only text/html", () =>
    run(
      Effect.gen(function* () {
        const html = page("<title>Not a page</title>");
        const { refusal } = yield* serve({
          "/json": () => HttpServerResponse.text(html, { contentType: "application/json" }),
          "/lookalike": () => HttpServerResponse.text(html, { contentType: "text/html-ish" }),
          "/error": () => HttpServerResponse.html(html).pipe(HttpServerResponse.setStatus(500)),
        });
        expect(yield* refusal("/json")).toBe("not-html");
        expect(yield* refusal("/lookalike")).toBe("not-html");
        expect(yield* refusal("/error")).toBe("unreachable");
      }),
    ),
  );
});
