import {
  THREAD_SYMBOL_PICTURE_MAX_BASE64_LENGTH,
  THREAD_SYMBOL_PICTURE_ROUTE_PREFIX,
  ThreadSymbolPictureError,
  ThreadSymbolPictureId,
  type ThreadSymbolPictureUploadInput,
} from "@t3tools/contracts/threadSymbol";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPictureId = Schema.is(ThreadSymbolPictureId);

const pictureFile = Effect.fnUntraced(function* (picture: string) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(stateDir, "thread-symbol-pictures", `${picture}.png`);
});

/** Saves a picture under the hash of its bytes, so saving the same one twice costs nothing. */
export const save = Effect.fn("ThreadSymbolPictures.save")(function* ({
  data,
}: ThreadSymbolPictureUploadInput) {
  if (data.length > THREAD_SYMBOL_PICTURE_MAX_BASE64_LENGTH) {
    return yield* new ThreadSymbolPictureError({ reason: "too-large" });
  }
  const decoded = Base64.decode(data);
  if (Result.isFailure(decoded) || PNG_SIGNATURE.some((byte, i) => decoded.success[i] !== byte)) {
    return yield* new ThreadSymbolPictureError({ reason: "not-a-png" });
  }
  const bytes = decoded.success;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  return yield* Effect.gen(function* () {
    const picture = Hex.encode(yield* digest.digest(Digest.sha256, bytes));
    const file = yield* pictureFile(picture);
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFile(file, bytes);
    return { picture };
  }).pipe(
    Effect.mapError((cause) => new ThreadSymbolPictureError({ reason: "write-failed", cause })),
  );
});

/**
 * Unauthenticated: the service worker loads a picture for a push with no page open. The name is
 * the hash of the bytes, so only someone told it can ask, and it says nothing about any thread.
 */
export const routeLayer = HttpRouter.add(
  "GET",
  `${THREAD_SYMBOL_PICTURE_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const picture =
      request.url.slice(THREAD_SYMBOL_PICTURE_ROUTE_PREFIX.length + 1).split("?")[0] ?? "";
    const notFound = HttpServerResponse.text("Not Found", { status: 404 });
    if (!isPictureId(picture)) return notFound;
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.readFile(yield* pictureFile(picture)).pipe(
      Effect.map((bytes) =>
        HttpServerResponse.uint8Array(bytes, {
          contentType: "image/png",
          headers: {
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        }),
      ),
      Effect.orElseSucceed(() => notFound),
    );
  }),
);
