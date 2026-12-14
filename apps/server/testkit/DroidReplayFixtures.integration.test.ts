import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { DroidOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/DroidAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Droid replay fixtures", () => {
  itRunsReplayFixtures("droid", (input) =>
    runReplayFixture({ ...input, harness: DroidOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
