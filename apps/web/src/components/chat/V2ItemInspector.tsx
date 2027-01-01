import { T, Var, useGT, useMessages } from "gt-react";
import { systemNoticeLabel } from "@t3tools/client-runtime/contract-labels";
import { providerErrorPresentation } from "@t3tools/client-runtime/work-log/presentation";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  fileReadExcerpt,
  fileSearchFailureText,
  isJsonToolText,
  toolArgumentLanguage,
  toolCallLines,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputImages,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import { commandHighlightLanguage } from "@t3tools/client-runtime/work-log/command-label";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { memo, type ReactNode, Suspense, use } from "react";

import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { useDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useTurnItemDetail } from "../../state/queries";
import { useEnvironmentQuerySelector } from "../../state/query";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileReadResult } from "./FileReadResult";
import { FileSearchResults } from "./FileSearchResults";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import {
  CommandOutputNotice,
  CommandOutputPanel,
  useCommandOutputStreaming,
} from "./CommandOutputPanel";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { ShellCommandBlock } from "./ShellCommandBlock";
import type { TurnItemSource } from "./timelineRowContext";
import {
  fileChangeInspectorPaths,
  fileReadNotFoundText,
  fileSearchInspectorShowsPattern,
  labelNamesFile,
} from "./V2ItemInspector.logic";

interface V2ItemInspectorProps {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly cwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onOpenToolDiff?: ((target: ToolCallDiffTarget) => void) | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
  readonly rowLabel?: string | undefined;
}

function jsonWithWrapPoints(text: string): ReactNode {
  if (!/[,:]/u.test(text)) return text;
  const parts: ReactNode[] = [];
  let start = 0;
  for (const { index } of text.matchAll(/[,:](?!\s)/gu)) {
    const end = index + 1;
    parts.push(text.slice(start, end), <wbr key={end} />);
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

function SyntaxTokens({
  text,
  language,
}: {
  readonly text: string;
  readonly language: "json" | "typescript" | "html";
}) {
  const diffThemeName = useDiffThemeName(useRenderedAppearance());
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { tokens } = highlighter.codeToTokens(text, {
    lang: language,
    theme: diffThemeName,
  });
  return tokens.flatMap((line, lineIndex) => [
    lineIndex > 0 ? "\n" : "",
    ...line.map((token) => (
      <span key={token.offset} style={{ color: token.color }}>
        {language === "json" ? jsonWithWrapPoints(token.content) : token.content}
      </span>
    )),
  ]);
}

const monoClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap break-words select-text";

function StructuredValue({
  value,
  highlightJson = false,
  language,
  inline = false,
}: {
  readonly value: unknown;
  readonly highlightJson?: boolean;
  readonly language?: "typescript" | "html" | "json";
  readonly inline?: boolean;
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return null;
  const syntax = language ?? (highlightJson && isJsonToolText(text) ? "json" : undefined);
  const fallback = syntax === "json" ? jsonWithWrapPoints(text) : text;
  const Tag = inline ? "span" : "pre";
  return (
    <Tag
      aria-keyshortcuts={inline ? undefined : "Space Shift+Space"}
      className={
        inline ? undefined : cn("max-h-80 overflow-auto text-muted-foreground", monoClassName)
      }
    >
      {syntax ? (
        <RenderErrorBoundary fallback={fallback}>
          <Suspense fallback={fallback}>
            <SyntaxTokens text={text} language={syntax} />
          </Suspense>
        </RenderErrorBoundary>
      ) : (
        fallback
      )}
    </Tag>
  );
}

function useFetchedTurnItem(
  projectedItem: OrchestrationV2ProjectedTurnItem,
  environmentId: EnvironmentId,
  source: TurnItemSource | undefined,
  skip = false,
) {
  const wireItem = projectedItem.item;
  const fetches = !skip && turnItemNeedsDetailFetch(wireItem);
  const detail = useTurnItemDetail(
    fetches
      ? {
          environmentId,
          threadId: projectedItem.sourceThreadId,
          itemId: projectedItem.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        }
      : null,
    source?.detail,
  );
  const fetchedItem = detail.data?.item;
  const item = fetchedItem?.type === wireItem.type ? fetchedItem : wireItem;
  return {
    item,
    output: {
      output: turnItemOutputText(item),
      images: turnItemOutputImages(item),
      environmentId,
      pending: item === wireItem && detail.isPending,
      unavailable: item === wireItem && detail.data?.item === null,
      error: item === wireItem ? detail.error : null,
      empty: fetches && item !== wireItem,
    },
  };
}

interface ToolOutputState {
  readonly output: string | null;
  readonly images: ReturnType<typeof turnItemOutputImages>;
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly unavailable: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}

function ToolOutputImages(props: ToolOutputState) {
  const gt = useGT();
  return props.images.map((resource) => (
    <ChatMarkdownAssetImage
      key={resource.index}
      environmentId={props.environmentId}
      resource={resource}
      alt={gt`Tool output image`}
      maxHeightRem={16}
      onImageExpand={props.onImageExpand}
    />
  ));
}

export function TurnItemDetailStatus(props: {
  readonly pending: boolean;
  readonly error: string | null;
  readonly unavailable?: boolean;
}) {
  const gt = useGT();
  if (props.pending) {
    return (
      <div className="text-muted-foreground text-xs italic">
        <T>Loading output…</T>
      </div>
    );
  }
  if (props.unavailable) {
    return (
      <div className="text-muted-foreground text-xs italic">
        {gt`Output is no longer available.`}
      </div>
    );
  }
  if (props.error) {
    return (
      <div className="text-destructive text-xs">
        <T>
          Couldn&apos;t load output: <Var>{props.error}</Var>
        </T>
      </div>
    );
  }
  return null;
}

function ToolOutput(props: ToolOutputState) {
  const gt = useGT();
  return props.output ? (
    <StructuredValue value={props.output} highlightJson />
  ) : props.pending ? (
    <div className="text-muted-foreground italic">
      <T>Loading output…</T>
    </div>
  ) : props.unavailable ? (
    <div className="text-muted-foreground italic">{gt`Output is no longer available.`}</div>
  ) : props.error ? (
    <div className="text-destructive">
      <T>
        Couldn&apos;t load output: <Var>{props.error}</Var>
      </T>
    </div>
  ) : props.empty && props.images.length === 0 ? (
    <div className="text-muted-foreground italic">
      <T>No output.</T>
    </div>
  ) : null;
}

export function FetchedToolOutput(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly fileRead: boolean;
  readonly cwd: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly fallbackBody: ReactNode;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
  readonly showsViewedImage?: boolean;
}) {
  const { item, output } = useFetchedTurnItem(
    props.projectedItem,
    props.environmentId,
    props.source,
  );
  const excerpt =
    props.fileRead && !props.showsViewedImage && output.images.length === 0
      ? fileReadExcerpt(item)
      : null;
  if (excerpt) return <FileReadResult excerpt={excerpt} workspaceRoot={props.workspaceRoot} />;

  const missingFile = props.fileRead ? fileReadNotFoundText(item, output.output, props.cwd) : null;
  if (missingFile && output.images.length === 0) {
    return <p className={cn(monoClassName, "wrap-anywhere text-destructive")}>{missingFile}</p>;
  }

  const showFallback = !(props.fileRead && item.status === "failed" && output.pending);
  return (
    <>
      {showFallback ? props.fallbackBody : null}
      <div className={cn("mt-1.5 space-y-1.5", monoClassName)}>
        <ToolOutputImages {...output} onImageExpand={props.onImageExpand} />
        <ToolOutput
          {...output}
          empty={output.empty && !props.showsViewedImage}
          onImageExpand={props.onImageExpand}
        />
      </div>
    </>
  );
}

function WebSearchResultLink(props: {
  readonly href: string;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const openLink = useOpenLink(props.threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
      onClick={(event) => {
        if (
          resolveLinkTarget({
            url: props.href,
            event,
            preference: linkTargetPreference,
            canOpenInApp: canOpenLinksInApp(props.threadRef),
          }) !== "app" &&
          // Chromium downloads Alt-clicked links, so desktop sends them to the system browser itself.
          !(isElectron && event.altKey)
        ) {
          return;
        }
        event.preventDefault();
        void openLink(props.href, { event }).catch(console.error);
      }}
    >
      {props.children}
      <ExternalLinkIcon className="size-3" />
    </a>
  );
}

// Scripts, file contents, and other large arguments get a height-capped block of their own
// instead of growing the inspector without bound after their key.
function isBlockToolArg(value: string): boolean {
  return value.length > 300 || value.includes("\n");
}

function ToolCallBody(
  props: ToolOutputState & {
    readonly tool: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
  },
) {
  const call = toolCallLines({ args: props.tool.input });
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      <ToolOutputImages {...props} />
      {call.args ? (
        <div className="text-foreground/85">
          {call.args.map((argument) => {
            const { key, text, inlineJson } = argument;
            const language = toolArgumentLanguage(argument, props.tool);
            return (
              <div key={key}>
                <span className="text-muted-foreground">{key} </span>
                {language ? (
                  <StructuredValue value={text} language={language} inline={inlineJson} />
                ) : isBlockToolArg(text) ? (
                  <StructuredValue value={text} />
                ) : (
                  text
                )}
              </div>
            );
          })}
        </div>
      ) : null}
      {call.argsText ? <StructuredValue value={call.argsText} highlightJson /> : null}
      <div className="border-t border-border/50 pt-1.5 first:border-t-0 first:pt-0 empty:hidden">
        <ToolOutput {...props} />
      </div>
    </div>
  );
}

interface StreamedCommand {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source: TurnItemSource["commandOutput"] | undefined;
}

function commandOutputAtom(command: StreamedCommand) {
  const input = { threadId: command.threadId, itemId: command.itemId };
  return command.source
    ? command.source(input)
    : orchestrationEnvironment.v2.commandOutput({ environmentId: command.environmentId, input });
}

/** Copies a shell command with its output, the way a tool call's frame copies its input and output. */
function ShellCopyButton(props: {
  readonly command: string;
  readonly output: string | null;
  readonly streamedCommand: StreamedCommand | undefined;
}) {
  const gt = useGT();
  const streamed = useEnvironmentQuerySelector(
    props.streamedCommand ? commandOutputAtom(props.streamedCommand) : null,
    selectEnvironmentQueryData,
  );
  const output = props.streamedCommand ? (streamed?.output.text ?? null) : props.output;
  const copyText = [props.command, output ? `Output:\n${output}` : ""].filter(Boolean).join("\n\n");
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1200,
    onError: (cause) =>
      reportMarkdownActionFailure({ operation: "copy-code-block", language: "shell" }, cause),
  });
  const label = isCopied ? gt`Copied` : gt`Copy code`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          className="ml-auto"
          onClick={() => copyToClipboard(copyText)}
          aria-label={label}
        />
      }
    >
      {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}

/** Frames a tool call like a chat code fence so it stands apart from the work log around it. */
function ToolCallFrame(props: {
  readonly command?: string;
  readonly args?: unknown;
  readonly output: string | null;
  /** The command whose streamed output replaces `output`. */
  readonly streamedCommand?: StreamedCommand | undefined;
  readonly children: ReactNode;
}) {
  const theme = useRenderedAppearance();
  const call = toolCallLines({ command: props.command, args: props.args });
  // Shares CommandOutputPanel's subscription. Streaming re-renders this frame, but React
  // skips the unchanged children element, so the body does not re-render with it.
  const streamed = useEnvironmentQuerySelector(
    props.streamedCommand ? commandOutputAtom(props.streamedCommand) : null,
    selectEnvironmentQueryData,
  );
  const input =
    call.command ??
    call.argsText ??
    (props.args === undefined ? "" : JSON.stringify(props.args, null, 2));
  const output = props.streamedCommand ? (streamed?.output.text ?? null) : props.output;
  const copyText = [input, output ? `Output:\n${output}` : ""].filter(Boolean).join("\n\n");
  return (
    <MarkdownCodeBlock
      code={copyText}
      language={call.command ? commandHighlightLanguage(call.command) : "json"}
      fenceTitle={null}
      theme={theme}
      isStreaming={false}
      canWrap={false}
      flush
    >
      <div className="px-3 pt-1 pb-2.5">{props.children}</div>
    </MarkdownCodeBlock>
  );
}

export const V2ItemInspector = memo(function V2ItemInspector(props: V2ItemInspectorProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const formatDiffCount = new Intl.NumberFormat(locale).format;
  // Command rows stream their output, including the final output, from the server.
  const environmentStreamsOutput = useCommandOutputStreaming(props.environmentId);
  const streamsOutput =
    (props.source === undefined
      ? environmentStreamsOutput
      : props.source.commandOutput !== undefined) &&
    props.projectedItem.item.type === "command_execution";
  const fetched = useFetchedTurnItem(
    props.projectedItem,
    props.environmentId,
    props.source,
    streamsOutput,
  );
  const item = fetched.item;
  const filePaths =
    item.type === "file_change" ? fileChangeInspectorPaths(item, props.workspaceRoot) : null;
  const showFileChangeCounts =
    item.type === "file_change" && (item.additions !== undefined || item.deletions !== undefined);
  const rowNamesFile =
    filePaths?.filePath != null && labelNamesFile(props.rowLabel ?? "", filePaths.filePath);
  const fileSearchFailure = item.type === "file_search" ? fileSearchFailureText(item) : null;
  const outputState = fetched.output;
  const showsOutputStatus =
    outputState.pending || outputState.unavailable || outputState.error !== null;
  return (
    <div
      className={cn("space-y-2 text-xs", item.type === "command_execution" && "pt-1")}
      data-v2-item-inspector={item.type}
    >
      {item.type === "reasoning" && (item.text || showsOutputStatus) ? (
        <div className="space-y-1.5">
          {item.text ? (
            <div className="rounded-md border border-border/45 bg-muted/15 p-2 italic text-muted-foreground">
              <ChatMarkdown
                text={item.text}
                cwd={props.cwd}
                threadRef={{
                  environmentId: props.environmentId,
                  threadId: props.projectedItem.sourceThreadId,
                }}
                lineBreaks
              />
            </div>
          ) : null}
          {showsOutputStatus ? <ToolOutput {...outputState} output={null} empty={false} /> : null}
        </div>
      ) : null}

      {item.type === "command_execution" ? (
        <ShellCommandBlock
          command={item.input}
          status={
            <>
              {item.exitCode !== undefined && item.exitCode !== 0 ? (
                <span className="shrink-0 font-mono text-destructive">
                  <T>
                    exit <Var>{item.exitCode}</Var>
                  </T>
                </span>
              ) : null}
              <ShellCopyButton
                command={item.input}
                output={outputState.output}
                streamedCommand={
                  streamsOutput
                    ? {
                        environmentId: props.environmentId,
                        threadId: props.projectedItem.sourceThreadId,
                        itemId: props.projectedItem.sourceItemId,
                        source: props.source?.commandOutput,
                      }
                    : undefined
                }
              />
            </>
          }
        >
          {streamsOutput ? (
            <CommandOutputPanel
              environmentId={props.environmentId}
              threadId={props.projectedItem.sourceThreadId}
              itemId={props.projectedItem.sourceItemId}
              source={props.source?.commandOutput}
              resizable="full"
            />
          ) : (
            <>
              <ToolOutput {...outputState} />
              {item.savedOutputPath !== undefined ? (
                <CommandOutputNotice path={item.savedOutputPath} />
              ) : null}
            </>
          )}
        </ShellCommandBlock>
      ) : null}

      {item.type === "file_change" && filePaths ? (
        <div className="space-y-1">
          {filePaths.lines.length > 0 ? (
            <ul className={cn("space-y-1 text-foreground", monoClassName)}>
              {filePaths.lines.map(({ key, text }) => (
                <li key={key}>{text}</li>
              ))}
            </ul>
          ) : null}
          {/* Skipped only when the row's label names the file and the panel shows something else. */}
          {filePaths.filePath &&
          !(rowNamesFile && (showFileChangeCounts || props.onOpenToolDiff)) ? (
            <div className={cn("wrap-anywhere text-foreground", monoClassName)}>
              {filePaths.filePath}
            </div>
          ) : null}
          {showFileChangeCounts || props.onOpenToolDiff ? (
            <div className="flex items-center gap-2">
              {showFileChangeCounts ? (
                <span
                  role="group"
                  aria-label={gt`${{ additions: item.additions ?? 0 }} additions, ${{ deletions: item.deletions ?? 0 }} deletions`}
                >
                  <span aria-hidden="true" className="text-diff-addition">
                    +{formatDiffCount(item.additions ?? 0)}
                  </span>{" "}
                  <span aria-hidden="true" className="text-diff-deletion">
                    -{formatDiffCount(item.deletions ?? 0)}
                  </span>
                </span>
              ) : null}
              {props.onOpenToolDiff ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    props.onOpenToolDiff?.({
                      threadId: props.projectedItem.sourceThreadId,
                      itemId: props.projectedItem.sourceItemId,
                      revision: turnItemDetailRevision(item),
                    })
                  }
                >
                  <T>Open diff</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          {item.status === "failed" && item.diffStr?.trim() ? (
            <StructuredValue value={item.diffStr} />
          ) : null}
        </div>
      ) : null}

      {item.type === "file_search" && fileSearchInspectorShowsPattern(item) ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.pattern}</div>
      ) : null}

      {item.type === "web_search" && item.patterns?.length ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.patterns.join("\n")}</div>
      ) : null}

      {fileSearchFailure ? (
        <pre
          aria-keyshortcuts="Space Shift+Space"
          className={cn("max-h-80 overflow-auto text-destructive", monoClassName)}
        >
          {fileSearchFailure}
        </pre>
      ) : item.type === "file_search" && item.results?.length ? (
        <FileSearchResults
          pattern={item.pattern}
          results={item.results}
          workspaceRoot={props.workspaceRoot}
        />
      ) : null}

      {item.type === "web_search" && item.results?.length ? (
        <ul className="space-y-1.5">
          {item.results.map((result) => {
            const safeHref = resolveExternalWebLinkHref(result.url);
            return (
              <li key={JSON.stringify(result)}>
                {safeHref ? (
                  <WebSearchResultLink
                    href={safeHref}
                    threadRef={{
                      environmentId: props.environmentId,
                      threadId: props.projectedItem.sourceThreadId,
                    }}
                  >
                    {result.title ?? result.url}
                  </WebSearchResultLink>
                ) : (
                  <p className="font-medium text-foreground">
                    {result.title ?? result.url ?? gt`Search result`}
                  </p>
                )}
                {result.snippet ? <p className="text-muted-foreground">{result.snippet}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {item.type === "dynamic_tool" ? (
        <ToolCallFrame args={item.input} output={outputState.output}>
          <ToolCallBody tool={item} {...outputState} onImageExpand={props.onImageExpand} />
        </ToolCallFrame>
      ) : null}

      {item.type === "approval_request" ? <StructuredValue value={item.prompt} /> : null}
      {item.type === "user_input_request" ? (
        <StructuredValue
          value={item.questions
            .map((question) =>
              [question.question, ...question.options.map((option) => `• ${option.label}`)].join(
                "\n",
              ),
            )
            .join("\n\n")}
        />
      ) : null}
      {item.type === "notification" ? (
        <ToolOutput
          {...outputState}
          output={outputState.output ?? (outputState.empty ? item.summary : null)}
        />
      ) : null}
      {item.type === "system_notice" ? (
        <StructuredValue value={systemNoticeLabel(item.message, m)} />
      ) : null}
      {item.type === "error" ? (
        <StructuredValue value={providerErrorPresentation(item, m, locale).detail} />
      ) : null}
      {item.type === "todo_list" ? (
        <StructuredValue
          value={item.steps
            .map(
              (step) =>
                `${step.status === "completed" ? "✓" : step.status === "running" ? "◉" : "○"} ${step.text}`,
            )
            .join("\n")}
        />
      ) : null}
    </div>
  );
});
