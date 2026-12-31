import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

// Written by public/sw.js; keep the names, shape and age limit in step.
const DATABASE_NAME = "t3code-share-inbox";
const STORE_NAME = "shares";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReceivedShare {
  readonly id: string;
  readonly createdAt: number;
  readonly title: string;
  readonly text: string;
  readonly url: string;
  readonly files: ReadonlyArray<File>;
}

function openInbox(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result
        .createObjectStore(STORE_NAME, { keyPath: "id" })
        .createIndex("createdAt", "createdAt");
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

async function withInbox<A>(use: (store: IDBObjectStore) => IDBRequest<A>): Promise<A> {
  const database = await openInbox();
  try {
    return await new Promise<A>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const request = use(transaction.objectStore(STORE_NAME));
      transaction.addEventListener("complete", () => resolve(request.result));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}

/** Waiting shares, newest first. Expired ones are deleted on the way. */
async function readShares(now: number): Promise<ReadonlyArray<ReceivedShare>> {
  const shares = await withInbox<ReceivedShare[]>((store) => {
    const request = store.index("createdAt").getAll();
    request.addEventListener("success", () => {
      for (const share of request.result as ReceivedShare[]) {
        if (now - share.createdAt > MAX_AGE_MS) store.delete(share.id);
      }
    });
    return request;
  });
  return shares.filter((share) => now - share.createdAt <= MAX_AGE_MS).toReversed();
}

class ShareInboxError extends Schema.TaggedError<ShareInboxError>()("ShareInboxError", {
  cause: Schema.Defect(),
}) {}

export const receivedSharesAtom = Atom.make(
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () => readShares(now),
      catch: (cause) => new ShareInboxError({ cause }),
    });
  }),
).pipe(Atom.withLabel("web:received-shares"));

export async function removeShare(id: string): Promise<void> {
  await withInbox((store) => store.delete(id));
  appAtomRegistry.refresh(receivedSharesAtom);
}

/** Takes what a notification press left for the composer of the thread at `path`. */
export async function takeComposerRequest(
  path: string,
): Promise<{ readonly text: string | null } | null> {
  const record = await withInbox<{ readonly text: string | null } | undefined>((store) => {
    const request = store.get(`composer:${path}`);
    request.addEventListener("success", () => {
      if (request.result !== undefined) store.delete(`composer:${path}`);
    });
    return request;
  });
  return record ?? null;
}
