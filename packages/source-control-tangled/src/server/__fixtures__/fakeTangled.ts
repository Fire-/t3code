import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import type {
  SourceControlProcessInput,
  SourceControlProcessOutput,
} from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as TangledCli from "../TangledCli.ts";
import * as TangledTickets from "../TangledTickets.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface FakeCall {
  readonly line: string;
  readonly repository: string | null;
  readonly stdin: string | undefined;
}

type Output = SourceControlProcessOutput;
type Answer = (
  input: SourceControlProcessInput,
) => Output | Effect.Effect<never, VcsProcessTimeoutError>;

export const answer =
  (value: unknown): Answer =>
  () =>
    TestSourceControlHost.processOutput(encodeJson(value));

export const failed =
  (stderr: string, exitCode = 1): Answer =>
  () =>
    TestSourceControlHost.processOutput("", {
      stderr,
      exitCode: ChildProcessSpawner.ExitCode(exitCode),
    });

export const timedOut: Answer = ({ operation, command, cwd, timeoutMs = 0 }) =>
  Effect.fail(new VcsProcessTimeoutError({ operation, command, cwd, timeoutMs }));

/** The latest patch as `listPatches` answers it. */
export const patches = (
  branch: string | null,
  options: { readonly oid?: string; readonly fork?: string } = {},
) =>
  answer({
    items: [
      {
        uri: "at://did:plc:repo/org.tangled.review.patch/3mzpatch22222",
        value: {
          $type: "org.tangled.review.patch",
          ticket: "12",
          base: { oid: "ae99abd582bb137cfbd234ab33332e4064efc98d" },
          head: { oid: options.oid ?? "ae47abd582bb137cfbd234ab33332e4064efc98d" },
          ...(branch === null ? {} : { source: { repo: options.fork ?? "did:plc:repo", branch } }),
          createdAt: "2026-11-24T09:00:00.000Z",
        },
      },
    ],
  });

export const patchesOf = (ticket: number | string) =>
  `util api org.tangled.temp.review.listPatches --field ticket=at://did:plc:repo/org.tangled.track.ticket/${ticket} `;

/** Answers `tangled` by the longest matching start of its command line, and fails on any other. */
export function fakeTangled(
  answers: Readonly<Record<string, Answer>>,
  options: TestSourceControlHost.TestSourceControlHostOptions = {},
) {
  const calls: Array<FakeCall> = [];
  const starts = Object.keys(answers).toSorted((a, b) => b.length - a.length);
  const host = TestSourceControlHost.layer({
    ...options,
    process: {
      run: (input) =>
        Effect.suspend(() => {
          const args = input.args.slice(3);
          const repository = args[0] === "--repo" ? args[1]! : null;
          const line = args.slice(repository === null ? 0 : 2).join(" ");
          const start = starts.find((candidate) => line.startsWith(candidate));
          if (input.command !== TangledCli.TANGLED_COMMAND || start === undefined)
            return Effect.die(`Unexpected ${input.command} ${line}`);
          calls.push({ line, repository, stdin: input.stdin });
          const output = answers[start]!(input);
          return Effect.isEffect(output) ? output : Effect.succeed(output);
        }),
    },
  });
  return {
    calls,
    layer: TangledTickets.layer.pipe(
      Layer.provideMerge(TangledCli.layer),
      Layer.provide(SourceControlRateLimit.layer),
      Layer.provideMerge(host),
    ),
  };
}
