import {
  type LinkPreview,
  LinkPreviewError,
  type LinkPreviewInput,
} from "@t3tools/contracts/linkPreview";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import { readLinkMetadata } from "./linkMetadata.ts";

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 512 * 1024;
const TIMEOUT = "5 seconds";
// Our own name first. The "like" part is what makes X send its Open Graph tags at all, and YouTube
// put them within the first 512 KB.
const USER_AGENT =
  "T3CodeLinkPreviewBot/1.0 (+https://t3.codes) like Discordbot/2.0 Twitterbot/1.0";

export class LinkPreviews extends Context.Service<
  LinkPreviews,
  {
    /** Reads a public web page's own title, description, site name and image. */
    readonly get: (input: LinkPreviewInput) => Effect.Effect<LinkPreview, LinkPreviewError>;
  }
>()("t3/linkPreview/LinkPreviews") {}

const fail = (reason: LinkPreviewError["reason"]) => new LinkPreviewError({ reason });

/** Without the fragment, which never reaches a server, or a login someone put in the address. */
function pageAddress(source: string, base?: URL): URL | undefined {
  if (!URL.canParse(source, base?.href)) return undefined;
  const url = new URL(source, base?.href);
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.username = "";
  url.password = "";
  url.hash = "";
  return url;
}

function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const charset =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i.exec(
      new TextDecoder("latin1").decode(bytes.subarray(0, 1_024)),
    )?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** The first `MAX_BODY_BYTES` of a body. The rest is never read. */
const readStart = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const bytes = new Uint8Array(MAX_BODY_BYTES);
    let size = 0;
    return body.pipe(
      Stream.takeUntil((chunk) => {
        const kept = chunk.subarray(0, MAX_BODY_BYTES - size);
        bytes.set(kept, size);
        size += kept.byteLength;
        return size === MAX_BODY_BYTES;
      }),
      Stream.runDrain,
      Effect.map(() => bytes.subarray(0, size)),
    );
  });

/** `allowedHosts` may be private, for tests; the server allows none. */
export const make = Effect.fn("LinkPreviews.make")(function* (allowedHosts: ReadonlyArray<string>) {
  // Refuses private addresses here and again as it connects, so DNS rebinding cannot reach one.
  const transport = McpWebhookTransport.make(allowedHosts);
  const http = Context.get(yield* Layer.build(transport.layerClient), HttpClient.HttpClient);

  const request = Effect.fn("LinkPreviews.request")(
    function* (url: URL) {
      yield* transport.check(url).pipe(Effect.mapError(() => fail("address-refused")));
      const response = yield* HttpClient.withScope(http)
        .execute(
          HttpClientRequest.get(url, {
            headers: {
              accept: "text/html",
              "accept-encoding": "identity",
              "user-agent": USER_AGENT,
            },
          }),
        )
        .pipe(Effect.mapError(() => fail("unreachable")));
      const { location } = response.headers;
      if (response.status >= 300 && response.status < 400 && location !== undefined) {
        const next = pageAddress(location, url);
        if (next === undefined) return yield* fail("address-refused");
        return next;
      }
      if (response.status < 200 || response.status >= 300) return yield* fail("unreachable");
      const contentType = response.headers["content-type"] ?? "";
      const encoding = response.headers["content-encoding"] ?? "identity";
      if (!/^\s*text\/html\s*(?:;|$)/i.test(contentType) || encoding !== "identity") {
        return yield* fail("not-html");
      }
      const body = yield* readStart(response.stream).pipe(
        Effect.mapError(() => fail("unreachable")),
      );
      return readLinkMetadata(decodeHtml(body, contentType), url);
    },
    Effect.scoped,
    // What someone shares stays out of traces, and the page learns nothing about this server.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );

  const lookUp = Effect.fn("LinkPreviews.lookUp")(
    function* (address: string) {
      let url = new URL(address);
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        const result = yield* request(url);
        if (!(result instanceof URL)) return result;
        url = result;
      }
      return yield* fail("too-many-redirects");
    },
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.fail(fail("timed-out")),
    }),
  );

  const cache = yield* Cache.makeWith(lookUp, {
    capacity: 100,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.seconds(30)),
  });

  return LinkPreviews.of({
    get: Effect.fn("LinkPreviews.get")(function* ({ url }) {
      const address = pageAddress(url);
      if (address === undefined) return yield* fail("address-refused");
      return yield* Cache.get(cache, address.href);
    }),
  });
});

export const layer = Layer.effect(LinkPreviews, make([]));
