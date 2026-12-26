import { expect, it, vi } from "vite-plus/test";

import type { PreparedConnection } from "../connection/model.ts";
import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
import { VoiceConnection } from "./connection.ts";

const connection = (label: string) => ({ label }) as unknown as PreparedConnection;
const unreachable = () =>
  new RemoteEnvironmentAuthUndeclaredStatusError({
    requestUrl: "https://environment.test/api/voice/transcribe",
    status: 502,
  });

it("waits for an environment that is away, then runs once on the new connection", async () => {
  const voice = new VoiceConnection();
  const run = vi.fn(async (prepared: PreparedConnection) => prepared.label);
  const result = voice.run(run, new AbortController().signal);
  expect(run).not.toHaveBeenCalled();
  voice.set(connection("after"));
  await expect(result).resolves.toBe("after");
  expect(run).toHaveBeenCalledOnce();
});

it.each([
  ["the request fails before the connection drops", unreachable, false],
  ["the connection drops before the request fails", () => new Error("interrupted"), true],
])("runs again on the next connection when %s", async (_, failure, dropsFirst) => {
  const voice = new VoiceConnection(connection("before"));
  const failed = Promise.withResolvers<string>();
  const run = vi.fn((prepared: PreparedConnection) =>
    prepared.label === "before" ? failed.promise : Promise.resolve(prepared.label),
  );
  const result = voice.run(run, new AbortController().signal);
  if (dropsFirst) voice.set(null);
  failed.reject(failure());
  await failed.promise.catch(() => undefined);
  voice.set(null);
  voice.set(connection("after"));
  await expect(result).resolves.toBe("after");
  expect(run).toHaveBeenCalledTimes(2);
});

it("reports a failure on a connection that stays, at once unless the environment was unreachable", async () => {
  vi.useFakeTimers();
  try {
    const voice = new VoiceConnection(connection("current"));
    const signal = new AbortController().signal;
    await expect(voice.run(() => Promise.reject(new Error("no model")), signal)).rejects.toThrow(
      "no model",
    );
    const run = vi.fn(() => Promise.reject(unreachable()));
    const result = expect(voice.run(run, signal)).rejects.toMatchObject({ status: 502 });
    await vi.runAllTimersAsync();
    await result;
    expect(run).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("stops waiting when the recording is cancelled", async () => {
  const voice = new VoiceConnection();
  const abort = new AbortController();
  const run = vi.fn(async () => "late");
  const result = voice.run(run, abort.signal);
  abort.abort(new Error("cancelled"));
  await expect(result).rejects.toThrow("cancelled");
  voice.set(connection("after"));
  expect(run).not.toHaveBeenCalled();
});
