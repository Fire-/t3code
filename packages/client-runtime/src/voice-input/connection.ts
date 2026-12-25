// oxlint-disable effecttsgo/global-timers -- one owned deadline inside a Promise-based recorder API.
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";

import type { PreparedConnection } from "../connection/model.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";

const isFetchError = Schema.is(RemoteEnvironmentAuthFetchError);
const isUndeclaredStatusError = Schema.is(RemoteEnvironmentAuthUndeclaredStatusError);

/** What a proxy or tunnel answers while the environment behind it restarts. */
const UNREACHABLE_STATUSES = new Set([502, 503, 504, 530]);
/** A request can fail moments before the connection is known to be gone. */
const DROP_GRACE_MS = 5_000;
const MAX_ATTEMPTS = 3;

function isUnreachable(error: unknown): boolean {
  if (isUndeclaredStatusError(error)) return UNREACHABLE_STATUSES.has(error.status);
  return (
    isFetchError(error) &&
    HttpClientError.isHttpClientError(error.cause) &&
    error.cause.reason._tag === "TransportError"
  );
}

/** The connection to a dictation's destination, which a server restart replaces mid-recording. */
export class VoiceConnection {
  private connection: PreparedConnection | null;
  private readonly listeners = new Set<() => void>();

  constructor(connection: PreparedConnection | null = null) {
    this.connection = connection;
  }

  get current(): PreparedConnection | null {
    return this.connection;
  }

  set(connection: PreparedConnection | null): void {
    this.connection = connection;
    for (const listener of this.listeners) listener();
  }

  /**
   * Runs `request` on the destination, waiting while it is away and running it again when a
   * restart cut it off. A failure on a connection that stays is the request's own.
   */
  async run<A>(
    request: (prepared: PreparedConnection) => Promise<A>,
    signal: AbortSignal,
  ): Promise<A> {
    let prepared = this.connection ?? (await this.replacement(null, 0, signal));
    for (let attempt = 1; ; attempt++) {
      try {
        return await request(prepared!);
      } catch (cause) {
        if (signal.aborted || attempt === MAX_ATTEMPTS) throw cause;
        const next = await this.replacement(
          prepared,
          isUnreachable(cause) ? DROP_GRACE_MS : 0,
          signal,
        );
        if (next === null) throw cause;
        prepared = next;
      }
    }
  }

  /** The connection after `lost`, however long that takes, or null if `lost` outlives `graceMs`. */
  private replacement(
    lost: PreparedConnection | null,
    graceMs: number,
    signal: AbortSignal,
  ): Promise<PreparedConnection | null> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        signal.removeEventListener("abort", onAbort);
        settle();
      };
      const onAbort = () => finish(() => reject(signal.reason));
      const check = () => {
        const { connection } = this;
        if (connection === lost) return;
        clearTimeout(timer);
        if (connection !== null) finish(() => resolve(connection));
      };
      if (signal.aborted) return onAbort();
      if (lost !== null && this.connection === lost) {
        if (graceMs === 0) return resolve(null);
        timer = setTimeout(() => finish(() => resolve(null)), graceMs);
      }
      this.listeners.add(check);
      signal.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }
}
