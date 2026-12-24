import type { PreparedConnection } from "../connection/model.ts";

/** The connection to a dictation's destination, which a server restart replaces mid-recording. */
export class VoiceConnection {
  private connection: PreparedConnection | null;

  constructor(connection: PreparedConnection | null = null) {
    this.connection = connection;
  }

  get current(): PreparedConnection | null {
    return this.connection;
  }

  set(connection: PreparedConnection | null): void {
    this.connection = connection;
  }
}
