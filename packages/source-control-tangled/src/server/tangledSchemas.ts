import * as Schema from "effect/Schema";

const OptionalString = Schema.optional(Schema.NullOr(Schema.String));
const OptionalNumber = Schema.optional(Schema.NullOr(Schema.Number));

/** A record's text is a Markdown object; tolerate a CLI that flattens it. */
const Markup = Schema.Union([Schema.String, Schema.Struct({ text: Schema.String })]);
export type TangledMarkup = typeof Markup.Type;

/** An account is its DID alone where the appview did not look its handle up. */
export const TangledAccount = Schema.Union([
  Schema.String,
  Schema.Struct({ did: Schema.String, handle: OptionalString, avatar: OptionalString }),
]);
export type TangledAccount = typeof TangledAccount.Type;

const RecordRef = Schema.Struct({ uri: Schema.String });

export const AuthStatusList = Schema.Array(
  Schema.Struct({
    current: Schema.Boolean,
    handle: Schema.String,
    did: Schema.String,
    valid: Schema.Boolean,
    status: Schema.String,
  }),
);
export type TangledLogin = (typeof AuthStatusList.Type)[number];

const RepoView = Schema.Struct({
  did: Schema.String,
  ownerHandle: OptionalString,
  owner: OptionalString,
  name: Schema.String,
  defaultBranch: OptionalString,
  spindle: OptionalString,
  url: OptionalString,
});
export type TangledRepo = typeof RepoView.Type;

const RepoCreated = Schema.Struct({
  did: OptionalString,
  name: Schema.String,
  url: OptionalString,
});

export const TangledComment = Schema.Struct({
  uri: Schema.String,
  body: Markup,
  createdAt: Schema.String,
  replyTo: Schema.optional(Schema.NullOr(RecordRef)),
  editor: OptionalString,
  embed: Schema.optional(Schema.NullOr(Schema.Struct({ commit: OptionalString }))),
});
export type TangledComment = typeof TangledComment.Type;

const Ticket = Schema.Struct({
  uri: Schema.String,
  author: TangledAccount,
  state: Schema.String,
  value: Schema.Struct({
    title: Markup,
    body: Schema.optional(Schema.NullOr(Markup)),
    tangledLabels: Schema.optional(
      Schema.NullOr(
        Schema.Array(Schema.Union([Schema.String, Schema.Struct({ key: Schema.String })])),
      ),
    ),
    assignees: Schema.optional(Schema.NullOr(Schema.Array(TangledAccount))),
    targetBranch: OptionalString,
    createdAt: Schema.String,
  }),
  commentCount: OptionalNumber,
  stateUpdatedAt: OptionalString,
});
export type TangledTicket = typeof Ticket.Type;

const TicketView = Schema.Struct({
  ...Ticket.fields,
  comments: Schema.optional(Schema.NullOr(Schema.Array(TangledComment))),
  diff: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ base: OptionalString, head: OptionalString, text: Schema.String }),
    ),
  ),
});
export type TangledTicketView = typeof TicketView.Type;

const Label = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  description: OptionalString,
  color: OptionalString,
  background: OptionalString,
});
export type TangledLabel = typeof Label.Type;

const Workflow = Schema.Struct({
  id: Schema.String,
  name: OptionalString,
  status: Schema.String,
  startedAt: OptionalString,
  finishedAt: OptionalString,
  error: OptionalString,
});

const Pipeline = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  createdAt: Schema.String,
  workflows: Schema.Array(Workflow),
});
export type TangledPipeline = typeof Pipeline.Type;

/** One line of `tangled pipeline logs --json`: a step starting or ending, or a line it printed. */
const PipelineLogFrame = Schema.Struct({
  workflow: OptionalString,
  step: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  content: OptionalString,
  command: OptionalString,
  status: OptionalString,
  outcome: OptionalString,
  stream: OptionalString,
});
export type TangledPipelineLogFrame = typeof PipelineLogFrame.Type;

const WriteResult = Schema.Struct({ uri: Schema.String, url: OptionalString });

const PatchList = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      value: Schema.Struct({
        head: Schema.Struct({ oid: Schema.String }),
        base: Schema.optional(Schema.NullOr(Schema.Struct({ oid: Schema.String }))),
        source: Schema.optional(
          Schema.NullOr(Schema.Struct({ repo: OptionalString, branch: OptionalString })),
        ),
        createdAt: OptionalString,
      }),
    }),
  ),
});
export type TangledPatch = (typeof PatchList.Type)["items"][number]["value"];

const CollaboratorList = Schema.Array(Schema.Struct({ subject: Schema.String }));

const MiniDoc = Schema.Struct({ did: Schema.String, handle: Schema.String });

/** What the appview knows about each reference in a response, by the source and type it came from. */
const EnrichedResponse = Schema.Struct({
  output: Schema.optional(Schema.NullOr(Schema.Struct({ cursor: OptionalString }))),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
      ),
    ),
  ),
});
export type TangledEnrichment = NonNullable<(typeof EnrichedResponse.Type)["data"]>;

const ReactionSummary = Schema.Struct({
  reactions: Schema.Array(
    Schema.Struct({
      reaction: Schema.String,
      count: Schema.Number,
      reactors: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      viewer: Schema.optional(Schema.NullOr(RecordRef)),
    }),
  ),
});

export const decodeAuthStatus = Schema.decodeEffect(Schema.fromJsonString(AuthStatusList));
export const decodeRepoView = Schema.decodeEffect(Schema.fromJsonString(RepoView));
export const decodeRepoCreated = Schema.decodeEffect(Schema.fromJsonString(RepoCreated));
export const decodeTicketList = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Ticket)));
export const decodeTicketView = Schema.decodeEffect(Schema.fromJsonString(TicketView));
export const decodeLabelList = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Label)));
export const decodePipelineList = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Pipeline)),
);
export const decodePipelineView = Schema.decodeEffect(Schema.fromJsonString(Pipeline));
export const decodePipelineLogFrame = Schema.decodeOption(Schema.fromJsonString(PipelineLogFrame));
export const decodeWriteResult = Schema.decodeEffect(Schema.fromJsonString(WriteResult));
export const decodePatchList = Schema.decodeEffect(Schema.fromJsonString(PatchList));
export const decodeCollaboratorList = Schema.decodeEffect(Schema.fromJsonString(CollaboratorList));
export const decodeMiniDoc = Schema.decodeEffect(Schema.fromJsonString(MiniDoc));
export const decodeReactionSummary = Schema.decodeUnknownOption(ReactionSummary);
export const decodeHandle = Schema.decodeUnknownOption(Schema.Struct({ handle: Schema.String }));
export const decodeEnrichedResponse = Schema.decodeEffect(Schema.fromJsonString(EnrichedResponse));
