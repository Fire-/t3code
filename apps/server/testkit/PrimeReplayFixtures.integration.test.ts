import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { PrimeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/PrimeAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Prime replay fixtures", () => {
  itRunsReplayFixtures("prime-agent", (input) =>
    runReplayFixture({ ...input, harness: PrimeOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
