import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";
import * as TangledIssueTracker from "./TangledIssueTracker.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";
import * as TangledTickets from "./TangledTickets.ts";

const services = TangledTickets.layer.pipe(Layer.provideMerge(TangledCli.layer));

const makeInstance = Effect.all({
  sourceControl: TangledSourceControlProvider.make,
  discovery: Effect.succeed(TangledSourceControlProvider.discovery),
  pullRequests: TangledPullRequestProvider.make,
  issues: TangledIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
