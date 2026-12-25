import { PeerDestinationChip, PeerDraftEnvironment } from "./chat/PeerDestination";
import { parsePeerDestination, type PeerDestination } from "@threadlines/shared/peerDestination";
import { findWebLinkSpans } from "@threadlines/shared/chatLinks";
import { CopyIcon, ExternalLinkIcon, PlugIcon } from "lucide-react";
import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { type ScopedThreadRef, type ServerProviderSkill } from "@threadlines/contracts";
import { serializeComposerMentionPath } from "~/composerMentionPath";
import {
  $applyNodeReplacement,
  $getNearestNodeFromDOMNode,
  $getNodeByKey,
  $createRangeSelection,
  $getSelection,
  $setSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_BACKSPACE_COMMAND,
  $getRoot,
  HISTORY_MERGE_TAG,
  HISTORY_PUSH_TAG,
  $addUpdateTag,
  DecoratorNode,
  TextNode,
  type EditorConfig,
  type ElementNode,
  type LexicalNode,
  type SerializedLexicalNode,
  type SerializedTextNode,
  type EditorState,
  type NodeKey,
  type Spread,
} from "lexical";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
  resolveNumberedListBreak,
} from "~/composer-logic";
import {
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "~/composer-editor-mentions";
import { isElectron } from "~/env";
import { openExternalUrl } from "~/lib/externalLinks";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  type TerminalContextDraft,
} from "~/lib/terminalContext";
import { cn, isMacPlatform } from "~/lib/utils";
import { basenameOfPath, inferEntryKindFromPath } from "~/lib/vscodeIconPath";
import { openUrlInBrowserPanel, readLinkOpenTarget } from "./browser/openInBrowserPanel";
import { ChatWebLink } from "./chat/ChatWebLink";
import { useThreadPullRequestLinks } from "./chat/ThreadPullRequestLinkContext";
import { VscodeEntryIcon } from "./chat/VscodeEntryIcon";
import { isLinkToPullRequest } from "./pull-requests/pullRequests.logic";
import { Button } from "./ui/button";
import { copyWithNotice } from "./ui/copyWithNotice";
import {
  COMPOSER_INLINE_CHIP_CLASS_NAME,
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME,
  COMPOSER_INLINE_STALE_SKILL_CHIP_CLASS_NAME,
  SKILL_CHIP_ICON_SVG,
} from "./composerInlineChip";
import { ComposerPendingTerminalContextChip } from "./chat/ComposerPendingTerminalContexts";
import {
  ComposerPromptSuggestion,
  type ComposerPromptSuggestionDisplay,
  canShowPromptCompletion,
  promptSuggestionAriaPlaceholder,
} from "./chat/ComposerPromptSuggestion";
import { formatProviderSkillDisplayName } from "~/providerSkillPresentation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const COMPOSER_EDITOR_HMR_KEY = `composer-editor-${Math.random().toString(36).slice(2)}`;
const SURROUND_SYMBOLS: [string, string][] = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["`", "`"],
  ["<", ">"],
  ["«", "»"],
  ["*", "*"],
  ["_", "_"],
];
const SURROUND_SYMBOLS_MAP = new Map<string, string>(SURROUND_SYMBOLS);
const BACKTICK_SURROUND_CLOSE_SYMBOL = SURROUND_SYMBOLS_MAP.get("`") ?? null;

type SerializedComposerMentionNode = Spread<
  {
    path: string;
    type: "composer-mention";
    version: 1;
  },
  SerializedLexicalNode
>;

type SerializedComposerSkillNode = Spread<
  {
    skillName: string;
    skillLabel?: string;
    skillDescription?: string;
    type: "composer-skill";
    version: 1;
  },
  SerializedLexicalNode
>;

type SerializedComposerTerminalContextNode = Spread<
  {
    context: TerminalContextDraft;
    type: "composer-terminal-context";
    version: 1;
  },
  SerializedLexicalNode
>;

const ComposerTerminalContextActionsContext = createContext<{
  onRemoveTerminalContext: (contextId: string) => void;
}>({
  onRemoveTerminalContext: () => {},
});

/**
 * Which `$skill` names the thread's selected provider can actually resolve.
 * Chips read this at render time, so switching provider restyles them without
 * rebuilding editor state. `authoritative` is false while the list is still
 * loading — chips stay normal rather than flashing a warning.
 */
export type ComposerSkillAvailability = {
  knownSkillNames: ReadonlySet<string>;
  pluginLabels?: ReadonlyMap<string, string>;
  authoritative: boolean;
  /** Tooltip for chips this provider cannot resolve. */
  staleReason: string;
};

const EMPTY_SKILL_AVAILABILITY: ComposerSkillAvailability = {
  knownSkillNames: new Set<string>(),
  authoritative: false,
  staleReason: "Not available with the selected provider",
};

const ComposerSkillAvailabilityContext =
  createContext<ComposerSkillAvailability>(EMPTY_SKILL_AVAILABILITY);

function ComposerDestination({
  destination,
  nodeKey,
}: {
  destination: PeerDestination;
  nodeKey: NodeKey;
}) {
  const environmentId = use(PeerDraftEnvironment);
  const [editor] = useLexicalComposerContext();
  return (
    <PeerDestinationChip
      environmentId={environmentId}
      destination={destination}
      onRemove={() => {
        editor.update(() => {
          const node = $getNodeByKey(nodeKey);
          if (node instanceof ComposerMentionNode) {
            node.selectPrevious();
            node.remove();
          }
        });
        editor.focus();
      }}
    />
  );
}

function ComposerMentionDecorator(props: { path: string }) {
  const theme = resolvedThemeFromDocument();
  const availability = use(ComposerSkillAvailabilityContext);
  const pluginId = props.path.startsWith("plugin://") ? props.path.slice("plugin://".length) : null;
  const label = pluginId && availability.pluginLabels?.get(pluginId);
  const stale = pluginId && availability.authoritative && !label;
  const chip = (
    <span
      className={
        stale ? COMPOSER_INLINE_STALE_SKILL_CHIP_CLASS_NAME : COMPOSER_INLINE_CHIP_CLASS_NAME
      }
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      {pluginId ? (
        <PlugIcon className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME} />
      ) : (
        <VscodeEntryIcon
          pathValue={props.path}
          kind={inferEntryKindFromPath(props.path)}
          theme={theme}
          className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME}
        />
      )}
      <span className={COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME}>
        {pluginId ? label || pluginId.split("@")[0] : basenameOfPath(props.path)}
      </span>
    </span>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" className="max-w-120 whitespace-normal leading-tight wrap-anywhere">
        {stale
          ? "Plugin unavailable. This mention will send as plain text."
          : (pluginId ?? props.path)}
      </TooltipPopup>
    </Tooltip>
  );
}

class ComposerMentionNode extends DecoratorNode<React.ReactElement> {
  __path: string;

  static override getType(): string {
    return "composer-mention";
  }

  static override clone(node: ComposerMentionNode): ComposerMentionNode {
    return new ComposerMentionNode(node.__path, node.__key);
  }

  static override importJSON(serializedNode: SerializedComposerMentionNode): ComposerMentionNode {
    return $createComposerMentionNode(serializedNode.path).updateFromJSON(serializedNode);
  }

  constructor(path: string, key?: NodeKey) {
    super(key);
    const normalizedPath = path.startsWith("@") ? path.slice(1) : path;
    this.__path = normalizedPath;
  }

  override exportJSON(): SerializedComposerMentionNode {
    return {
      ...super.exportJSON(),
      path: this.__path,
      type: "composer-mention",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "inline-flex align-middle leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    return `@${serializeComposerMentionPath(this.__path)}`;
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    const destination = parsePeerDestination(`@${this.__path}`);
    return destination ? (
      <ComposerDestination destination={destination} nodeKey={this.__key} />
    ) : (
      <ComposerMentionDecorator path={this.__path} />
    );
  }
}

function $createComposerMentionNode(path: string): ComposerMentionNode {
  return $applyNodeReplacement(new ComposerMentionNode(path));
}

function resolveSkillDescription(
  skill: Pick<ServerProviderSkill, "shortDescription" | "description">,
): string | null {
  const shortDescription = skill.shortDescription?.trim();
  if (shortDescription) {
    return shortDescription;
  }
  const description = skill.description?.trim();
  return description || null;
}

type ComposerSkillMetadata = {
  label: string;
  description: string | null;
};

function skillMetadataByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyMap<string, ComposerSkillMetadata> {
  return new Map(
    skills.map((skill) => [
      skill.name,
      {
        label: formatProviderSkillDisplayName(skill),
        description: resolveSkillDescription(skill),
      },
    ]),
  );
}

function ComposerSkillDecorator(props: {
  skillName: string;
  skillLabel: string;
  skillDescription: string | null;
}) {
  const availability = use(ComposerSkillAvailabilityContext);
  const isStale = availability.authoritative && !availability.knownSkillNames.has(props.skillName);
  const chip = (
    <span
      className={
        isStale
          ? COMPOSER_INLINE_STALE_SKILL_CHIP_CLASS_NAME
          : COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME
      }
      contentEditable={false}
      spellCheck={false}
      data-composer-skill-chip="true"
      {...(isStale ? { "data-composer-skill-stale": "true" } : {})}
    >
      <span
        aria-hidden="true"
        className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME}
        dangerouslySetInnerHTML={{ __html: SKILL_CHIP_ICON_SVG }}
      />
      <span className={COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME}>{props.skillLabel}</span>
    </span>
  );

  const tooltip = isStale ? availability.staleReason : props.skillDescription;
  if (!tooltip) {
    return chip;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" className="max-w-120 whitespace-normal leading-tight">
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

class ComposerSkillNode extends DecoratorNode<React.ReactElement> {
  __skillName: string;
  __skillLabel: string;
  __skillDescription: string | null;

  static override getType(): string {
    return "composer-skill";
  }

  static override clone(node: ComposerSkillNode): ComposerSkillNode {
    return new ComposerSkillNode(
      node.__skillName,
      node.__skillLabel,
      node.__skillDescription,
      node.__key,
    );
  }

  static override importJSON(serializedNode: SerializedComposerSkillNode): ComposerSkillNode {
    return $createComposerSkillNode(
      serializedNode.skillName,
      serializedNode.skillLabel ?? serializedNode.skillName,
      serializedNode.skillDescription ?? null,
    ).updateFromJSON(serializedNode);
  }

  constructor(
    skillName: string,
    skillLabel: string,
    skillDescription: string | null,
    key?: NodeKey,
  ) {
    super(key);
    const normalizedSkillName = skillName.startsWith("$") ? skillName.slice(1) : skillName;
    this.__skillName = normalizedSkillName;
    this.__skillLabel = skillLabel;
    this.__skillDescription = skillDescription;
  }

  override exportJSON(): SerializedComposerSkillNode {
    return {
      ...super.exportJSON(),
      skillName: this.__skillName,
      skillLabel: this.__skillLabel,
      ...(this.__skillDescription ? { skillDescription: this.__skillDescription } : {}),
      type: "composer-skill",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "inline-flex align-middle leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    return `$${this.__skillName}`;
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    return (
      <ComposerSkillDecorator
        skillName={this.__skillName}
        skillLabel={this.__skillLabel}
        skillDescription={this.__skillDescription}
      />
    );
  }
}

function $createComposerSkillNode(
  skillName: string,
  skillLabel: string,
  skillDescription: string | null,
): ComposerSkillNode {
  return $applyNodeReplacement(new ComposerSkillNode(skillName, skillLabel, skillDescription));
}

function ComposerTerminalContextDecorator(props: { context: TerminalContextDraft }) {
  return <ComposerPendingTerminalContextChip context={props.context} />;
}

class ComposerTerminalContextNode extends DecoratorNode<React.ReactElement> {
  __context: TerminalContextDraft;

  static override getType(): string {
    return "composer-terminal-context";
  }

  static override clone(node: ComposerTerminalContextNode): ComposerTerminalContextNode {
    return new ComposerTerminalContextNode(node.__context, node.__key);
  }

  static override importJSON(
    serializedNode: SerializedComposerTerminalContextNode,
  ): ComposerTerminalContextNode {
    return $createComposerTerminalContextNode(serializedNode.context);
  }

  constructor(context: TerminalContextDraft, key?: NodeKey) {
    super(key);
    this.__context = context;
  }

  override exportJSON(): SerializedComposerTerminalContextNode {
    return {
      ...super.exportJSON(),
      context: this.__context,
      type: "composer-terminal-context",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "inline-flex align-middle leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    return INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    return <ComposerTerminalContextDecorator context={this.__context} />;
  }
}

function $createComposerTerminalContextNode(
  context: TerminalContextDraft,
): ComposerTerminalContextNode {
  return $applyNodeReplacement(new ComposerTerminalContextNode(context));
}

type SerializedComposerCommandTextNode = Spread<
  {
    type: "composer-command";
    version: 1;
  },
  SerializedTextNode
>;

/**
 * Leading slash-command token (`/goal`, `/plan`, …) tinted in place, the way
 * Codex and Claude Code style recognized commands. Serializes as plain text —
 * prompt segmentation, cursor collapse/expand mapping, and drafts never see
 * it — and a paired transform demotes it back to a plain TextNode the moment
 * it stops being the prompt's leading recognized command.
 */
class ComposerCommandTextNode extends TextNode {
  static override getType(): string {
    return "composer-command";
  }

  static override clone(node: ComposerCommandTextNode): ComposerCommandTextNode {
    return new ComposerCommandTextNode(node.__text, node.__key);
  }

  static override importJSON(
    serializedNode: SerializedComposerCommandTextNode,
  ): ComposerCommandTextNode {
    return $createComposerCommandTextNode(serializedNode.text).updateFromJSON(serializedNode);
  }

  override exportJSON(): SerializedComposerCommandTextNode {
    return {
      ...super.exportJSON(),
      type: "composer-command",
      version: 1,
    };
  }

  override createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config);
    dom.classList.add("composer-command-token");
    return dom;
  }

  override isTextEntity(): true {
    return true;
  }

  // Typing at either edge lands in sibling text nodes so the token itself
  // stays canonical; the revalidation transform handles the rest.
  override canInsertTextBefore(): boolean {
    return false;
  }

  override canInsertTextAfter(): boolean {
    return false;
  }
}

function $createComposerCommandTextNode(text: string): ComposerCommandTextNode {
  return $applyNodeReplacement(new ComposerCommandTextNode(text));
}

// Provider command names are not always plain words: Claude exposes plugin
// skills as `plugin:skill`, and both providers allow digits and underscores.
// The token still only styles when it matches a recognized name.
const LEADING_COMMAND_TOKEN_REGEX = /^\/([a-z][a-z0-9:_-]*)(?=\s|$)/i;

/** The token is only styleable while it is the very start of the prompt: the
 *  first text of the first paragraph, with nothing before it. */
function $isLeadingPromptNode(node: TextNode): boolean {
  if (node.getPreviousSibling() !== null) {
    return false;
  }
  const paragraph = node.getParent();
  if (paragraph === null || !$isElementNode(paragraph)) {
    return false;
  }
  return paragraph.getPreviousSibling() === null && paragraph.getParent() === $getRoot();
}

function ComposerCommandHighlightPlugin(props: { recognizedSlashCommands: ReadonlyArray<string> }) {
  const [editor] = useLexicalComposerContext();
  const recognizedRef = useRef<ReadonlySet<string>>(new Set());
  recognizedRef.current = new Set(props.recognizedSlashCommands.map((name) => name.toLowerCase()));

  useEffect(() => {
    const unregisterPromote = editor.registerNodeTransform(TextNode, (node) => {
      if (node instanceof ComposerCommandTextNode) {
        return;
      }
      if (!node.isSimpleText() || !$isLeadingPromptNode(node)) {
        return;
      }
      const match = LEADING_COMMAND_TOKEN_REGEX.exec(node.getTextContent());
      if (!match || !recognizedRef.current.has(match[1]?.toLowerCase() ?? "")) {
        return;
      }
      const token = match[0];
      let target = node;
      if (node.getTextContent().length > token.length) {
        const [head] = node.splitText(token.length);
        if (head === undefined) {
          return;
        }
        target = head;
      }
      target.replace($createComposerCommandTextNode(token));
    });

    const unregisterDemote = editor.registerNodeTransform(ComposerCommandTextNode, (node) => {
      const text = node.getTextContent();
      const match = LEADING_COMMAND_TOKEN_REGEX.exec(text);
      const exactToken =
        match !== null &&
        match[0] === text &&
        recognizedRef.current.has(match[1]?.toLowerCase() ?? "");
      const next = node.getNextSibling();
      const boundaryIntact =
        next === null || !$isTextNode(next) || /^\s/.test(next.getTextContent());
      if (exactToken && boundaryIntact && $isLeadingPromptNode(node)) {
        return;
      }
      node.replace($createTextNode(text));
    });

    return () => {
      unregisterPromote();
      unregisterDemote();
    };
  }, [editor]);

  return null;
}

type SerializedComposerKeywordTextNode = Spread<
  {
    type: "composer-keyword";
    version: 1;
  },
  SerializedTextNode
>;

/**
 * Claude's "ultracode" tinted in Ultracode's violet wherever it is typed, so
 * the writer sees the message will run as a workflow. Like the command token
 * it serializes as plain text and only styles; a transform demotes it the
 * moment it stops being exactly the word, or highlighting is turned off.
 */
class ComposerKeywordTextNode extends TextNode {
  static override getType(): string {
    return "composer-keyword";
  }

  static override clone(node: ComposerKeywordTextNode): ComposerKeywordTextNode {
    return new ComposerKeywordTextNode(node.__text, node.__key);
  }

  static override importJSON(
    serializedNode: SerializedComposerKeywordTextNode,
  ): ComposerKeywordTextNode {
    return $createComposerKeywordTextNode(serializedNode.text).updateFromJSON(serializedNode);
  }

  override exportJSON(): SerializedComposerKeywordTextNode {
    return {
      ...super.exportJSON(),
      type: "composer-keyword",
      version: 1,
    };
  }

  override createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config);
    dom.classList.add("composer-keyword-token");
    return dom;
  }

  override isTextEntity(): true {
    return true;
  }

  override canInsertTextBefore(): boolean {
    return false;
  }

  override canInsertTextAfter(): boolean {
    return false;
  }
}

function $createComposerKeywordTextNode(text: string): ComposerKeywordTextNode {
  return $applyNodeReplacement(new ComposerKeywordTextNode(text));
}

type SerializedComposerLinkTextNode = Spread<
  {
    type: "composer-link";
    version: 1;
  },
  SerializedTextNode
>;

/**
 * A web URL or bare `localhost:port` styled in place inside the composer.
 * Serializes as plain text and leaves `canInsertTextAfter` at its default so
 * editing and extending a URL behaves like ordinary typing while remaining
 * visually unmistakable and clickable.
 */
class ComposerLinkTextNode extends TextNode {
  static override getType(): string {
    return "composer-link";
  }

  static override clone(node: ComposerLinkTextNode): ComposerLinkTextNode {
    return new ComposerLinkTextNode(node.__text, node.__key);
  }

  static override importJSON(serializedNode: SerializedComposerLinkTextNode): ComposerLinkTextNode {
    return $createComposerLinkTextNode(serializedNode.text).updateFromJSON(serializedNode);
  }

  override exportJSON(): SerializedComposerLinkTextNode {
    return {
      ...super.exportJSON(),
      type: "composer-link",
      version: 1,
    };
  }

  override createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config);
    dom.classList.add("composer-link-token");
    dom.setAttribute("spellcheck", "false");
    return dom;
  }
}

function $createComposerLinkTextNode(text: string): ComposerLinkTextNode {
  return $applyNodeReplacement(new ComposerLinkTextNode(text));
}

function $isLinkRunTextNode(node: LexicalNode | null): node is TextNode {
  if (node === null || !$isTextNode(node)) {
    return false;
  }
  return (
    node.isSimpleText() ||
    node instanceof ComposerLinkTextNode ||
    node instanceof ComposerKeywordTextNode
  );
}

function resolveSelectionPointInTextNodes(
  nodes: ReadonlyArray<TextNode>,
  targetOffset: number,
): { key: string; offset: number; type: "text" } | null {
  let remaining = targetOffset;
  for (let index = 0; index < nodes.length; index += 1) {
    const candidate = nodes[index]!;
    const size = candidate.getTextContentSize();
    if (remaining <= size || index === nodes.length - 1) {
      return {
        key: candidate.getKey(),
        offset: Math.max(0, Math.min(remaining, size)),
        type: "text",
      };
    }
    remaining -= size;
  }
  return null;
}

/**
 * Reconciles every contiguous run of plain/link/keyword text siblings against
 * `findWebLinkSpans`, touching only nodes that disagree with the detected spans.
 * Uses a linear two-pointer comparison, skips nodes freshly produced within the
 * same update to avoid O(N^2) work on large pastes, and updates a leading plain
 * or link node in place whenever possible so Blink keeps existing spellcheck
 * markers on unaffected prefix words.
 */
function $normalizeComposerLinkRun(node: TextNode, freshlyNormalizedKeys: Set<NodeKey>): void {
  if (freshlyNormalizedKeys.delete(node.getKey())) {
    return;
  }
  if (!$isLinkRunTextNode(node)) {
    return;
  }
  const parent = node.getParent();
  if (parent === null || !$isElementNode(parent)) {
    return;
  }

  let first: TextNode = node;
  while (true) {
    const prev = first.getPreviousSibling();
    if (!$isLinkRunTextNode(prev)) {
      break;
    }
    first = prev;
  }

  const runNodes: TextNode[] = [];
  let cursor: LexicalNode | null = first;
  while ($isLinkRunTextNode(cursor)) {
    runNodes.push(cursor);
    cursor = cursor.getNextSibling();
  }

  let fullText = "";
  const nodeRanges: Array<{ node: TextNode; start: number; end: number }> = [];
  for (const runNode of runNodes) {
    const start = fullText.length;
    const text = runNode.getTextContent();
    fullText += text;
    nodeRanges.push({ node: runNode, start, end: fullText.length });
  }

  const spans = findWebLinkSpans(fullText);

  // Two-pointer O(N + M) comparison between ordered nodeRanges and ordered spans.
  const isDirtyNode = new Array<boolean>(nodeRanges.length).fill(false);
  let hasDirty = false;
  let spanIndex = 0;
  for (let nodeIndex = 0; nodeIndex < nodeRanges.length; nodeIndex += 1) {
    const { node: candidate, start, end } = nodeRanges[nodeIndex]!;
    while (spanIndex < spans.length && spans[spanIndex]!.end <= start) {
      spanIndex += 1;
    }
    const currentSpan = spans[spanIndex];
    const dirty =
      candidate instanceof ComposerLinkTextNode
        ? currentSpan === undefined || currentSpan.start !== start || currentSpan.end !== end
        : currentSpan !== undefined && currentSpan.start < end && currentSpan.end > start;
    if (dirty) {
      isDirtyNode[nodeIndex] = true;
      hasDirty = true;
    }
  }

  if (!hasDirty) {
    return;
  }

  // Process each contiguous dirty segment separately so unaffected siblings
  // keep their DOM nodes, keys, and browser spellcheck markers intact.
  let segStart = 0;
  let segSpanIndex = 0;
  while (segStart < nodeRanges.length) {
    if (!isDirtyNode[segStart]) {
      segStart += 1;
      continue;
    }
    let segEnd = segStart;
    while (segEnd + 1 < nodeRanges.length && isDirtyNode[segEnd + 1]) {
      segEnd += 1;
    }

    const segmentRanges = nodeRanges.slice(segStart, segEnd + 1);
    const segmentTextStart = segmentRanges[0]!.start;
    const segmentTextEnd = segmentRanges[segmentRanges.length - 1]!.end;
    const segmentText = fullText.slice(segmentTextStart, segmentTextEnd);
    const firstParentIndex = segmentRanges[0]!.node.getIndexWithinParent();
    const lastParentIndex = segmentRanges[segmentRanges.length - 1]!.node.getIndexWithinParent();

    const selection = $getSelection();
    let savedAnchorOffset: number | null = null;
    let savedFocusOffset: number | null = null;

    if ($isRangeSelection(selection)) {
      const readOffsetInSegment = (point: {
        key: string;
        offset: number;
        type: "text" | "element";
      }): number | null => {
        if (point.type === "text") {
          const hit = segmentRanges.find((entry) => entry.node.getKey() === point.key);
          if (!hit) {
            return null;
          }
          return hit.start - segmentTextStart + Math.min(point.offset, hit.end - hit.start);
        }
        if (
          point.type === "element" &&
          point.key === parent.getKey() &&
          point.offset >= firstParentIndex &&
          point.offset <= lastParentIndex + 1
        ) {
          if (point.offset === lastParentIndex + 1) {
            return segmentText.length;
          }
          const targetRange = segmentRanges[point.offset - firstParentIndex];
          return targetRange ? targetRange.start - segmentTextStart : null;
        }
        return null;
      };

      savedAnchorOffset = readOffsetInSegment(selection.anchor);
      savedFocusOffset = readOffsetInSegment(selection.focus);
    }

    while (segSpanIndex < spans.length && spans[segSpanIndex]!.end <= segmentTextStart) {
      segSpanIndex += 1;
    }
    const segmentSpans: typeof spans = [];
    while (segSpanIndex < spans.length && spans[segSpanIndex]!.start < segmentTextEnd) {
      segmentSpans.push(spans[segSpanIndex]!);
      segSpanIndex += 1;
    }

    const leadingNode = segmentRanges[0]!.node;
    const firstSpan = segmentSpans[0];
    const reuseLeadingPlain =
      leadingNode.isSimpleText() && (firstSpan === undefined || firstSpan.start > segmentTextStart);
    const reuseLeadingLink =
      leadingNode instanceof ComposerLinkTextNode &&
      firstSpan !== undefined &&
      firstSpan.start === segmentTextStart;

    const replacementNodes: TextNode[] = [];
    let localCursor = segmentTextStart;

    if (reuseLeadingPlain) {
      const prefixEnd = firstSpan ? firstSpan.start : segmentTextEnd;
      leadingNode.setTextContent(fullText.slice(segmentTextStart, prefixEnd));
      replacementNodes.push(leadingNode);
      localCursor = prefixEnd;
    } else if (reuseLeadingLink && firstSpan) {
      leadingNode.setTextContent(firstSpan.text);
      replacementNodes.push(leadingNode);
      localCursor = firstSpan.end;
    }

    const remainingSpans = reuseLeadingLink ? segmentSpans.slice(1) : segmentSpans;
    for (const span of remainingSpans) {
      if (span.start > localCursor) {
        replacementNodes.push($createTextNode(fullText.slice(localCursor, span.start)));
      }
      replacementNodes.push($createComposerLinkTextNode(span.text));
      localCursor = span.end;
    }
    if (localCursor < segmentTextEnd) {
      replacementNodes.push($createTextNode(fullText.slice(localCursor, segmentTextEnd)));
    }

    if (reuseLeadingPlain || reuseLeadingLink) {
      let insertAfter: LexicalNode = leadingNode;
      for (let index = 1; index < replacementNodes.length; index += 1) {
        const nextNode = replacementNodes[index]!;
        insertAfter.insertAfter(nextNode);
        insertAfter = nextNode;
      }
      for (let index = 1; index < segmentRanges.length; index += 1) {
        segmentRanges[index]!.node.remove();
      }
    } else {
      for (const replacement of replacementNodes) {
        leadingNode.insertBefore(replacement);
      }
      for (const oldEntry of segmentRanges) {
        oldEntry.node.remove();
      }
    }

    for (const replacement of replacementNodes) {
      freshlyNormalizedKeys.add(replacement.getKey());
    }

    if (
      $isRangeSelection(selection) &&
      (savedAnchorOffset !== null || savedFocusOffset !== null) &&
      replacementNodes.length > 0
    ) {
      const nextAnchor =
        savedAnchorOffset !== null
          ? resolveSelectionPointInTextNodes(replacementNodes, savedAnchorOffset)
          : null;
      const nextFocus =
        savedFocusOffset !== null
          ? resolveSelectionPointInTextNodes(replacementNodes, savedFocusOffset)
          : null;
      if (nextAnchor) {
        selection.anchor.set(nextAnchor.key, nextAnchor.offset, nextAnchor.type);
      }
      if (nextFocus) {
        selection.focus.set(nextFocus.key, nextFocus.offset, nextFocus.type);
      }
    }

    segStart = segEnd + 1;
  }
}

interface ActiveComposerLinkPill {
  readonly nodeKey: NodeKey;
  readonly href: string;
  readonly pointerType: "touch" | "mouse";
  readonly anchorRect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  readonly promptText: string;
}

function isComposerLinkOpenModifier(event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
}): boolean {
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function findClickedLineFragmentRect(
  element: HTMLElement,
  clientY: number | null,
): { left: number; top: number; right: number; bottom: number } {
  const rects = Array.from(element.getClientRects()).filter(
    (rect) => rect.width > 0 || rect.height > 0,
  );
  if (rects.length === 0) {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
  }
  if (clientY === null) {
    const first = rects[0]!;
    return { left: first.left, top: first.top, right: first.right, bottom: first.bottom };
  }
  let best = rects[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const rect of rects) {
    const distance =
      clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = rect;
    }
  }
  return { left: best.left, top: best.top, right: best.right, bottom: best.bottom };
}

function closestComposerLinkElement(target: EventTarget | null): HTMLElement | null {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return element?.closest<HTMLElement>(".composer-link-token") ?? null;
}

function ComposerLinkPlugin(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly disabled: boolean;
  readonly editorWrapperRef: React.RefObject<HTMLDivElement | null>;
  readonly linkPillContainerRef?: React.RefObject<HTMLElement | null> | undefined;
}) {
  const [editor] = useLexicalComposerContext();
  const pullRequestLinks = useThreadPullRequestLinks();
  const [activePill, setActivePill] = useState<ActiveComposerLinkPill | null>(null);
  const [mousePosition, setMousePosition] = useState<{
    readonly forPill: ActiveComposerLinkPill;
    readonly left: number;
    readonly top: number;
  } | null>(null);
  const [prevDisabled, setPrevDisabled] = useState(props.disabled);
  if (prevDisabled !== props.disabled) {
    setPrevDisabled(props.disabled);
    if (props.disabled && activePill !== null) {
      setActivePill(null);
      setMousePosition(null);
    }
  }
  const visiblePill = props.disabled ? null : activePill;
  const activePillRef = useRef<ActiveComposerLinkPill | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const interactingWithPillRef = useRef(false);
  const lastPointerDownRef = useRef<{
    pointerType: "touch" | "mouse";
    clientY: number;
    timeStamp: number;
  } | null>(null);

  const dismissPill = useCallback(() => {
    setActivePill(null);
    setMousePosition(null);
  }, []);

  useLayoutEffect(() => {
    activePillRef.current = activePill;
  }, [activePill]);

  const openLinkDirect = useEffectEvent((href: string) => {
    // Modifier-click in the composer follows the user's "Open links in" setting.
    if (readLinkOpenTarget() === "external") {
      openExternalUrl(href);
      return;
    }
    const tabPullRequest =
      pullRequestLinks?.pullRequests.find((pullRequest) =>
        isLinkToPullRequest(href, pullRequest.url),
      ) ?? null;
    if (tabPullRequest !== null) {
      pullRequestLinks?.open(tabPullRequest.number);
      return;
    }
    if (isElectron && props.threadRef !== null && openUrlInBrowserPanel(props.threadRef, href)) {
      return;
    }
    openExternalUrl(href);
  });

  // Register link promotion/demotion transforms.
  useEffect(() => {
    const freshlyNormalizedKeys = new Set<NodeKey>();
    const unregisterText = editor.registerNodeTransform(TextNode, (node) => {
      $normalizeComposerLinkRun(node, freshlyNormalizedKeys);
    });
    const unregisterLink = editor.registerNodeTransform(ComposerLinkTextNode, (node) => {
      $normalizeComposerLinkRun(node, freshlyNormalizedKeys);
    });
    const unregisterClear = editor.registerUpdateListener(() => {
      freshlyNormalizedKeys.clear();
    });
    return () => {
      unregisterText();
      unregisterLink();
      unregisterClear();
    };
  }, [editor]);

  // Mark the active link element with `data-link-active` while the pill shows.
  useLayoutEffect(() => {
    if (!visiblePill) {
      return;
    }
    const dom = editor.getElementByKey(visiblePill.nodeKey);
    if (!dom) {
      return;
    }
    dom.setAttribute("data-link-active", "");
    return () => {
      dom.removeAttribute("data-link-active");
    };
  }, [editor, visiblePill]);

  // Dismiss the pill on text changes, range selections, or caret leaving the link.
  useEffect(() => {
    return editor.registerUpdateListener(
      ({ editorState, prevEditorState, dirtyElements, dirtyLeaves }) => {
        const pill = activePillRef.current;
        if (!pill) {
          return;
        }
        const selectionChanged = prevEditorState._selection !== editorState._selection;
        const contentMutated = dirtyElements.size > 0 || dirtyLeaves.size > 0;
        if (!selectionChanged && !contentMutated) {
          return;
        }
        let shouldDismiss = false;
        editorState.read(() => {
          if ($getRoot().getTextContent() !== pill.promptText) {
            shouldDismiss = true;
            return;
          }
          const linkNode = $getNodeByKey(pill.nodeKey);
          if (!(linkNode instanceof ComposerLinkTextNode)) {
            shouldDismiss = true;
            return;
          }
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
            shouldDismiss = true;
            return;
          }
          if (selection.anchor.getNode().getKey() !== pill.nodeKey) {
            shouldDismiss = true;
          }
        });
        if (shouldDismiss) {
          dismissPill();
        }
      },
    );
  }, [dismissPill, editor]);

  // Escape dismisses the pill without propagating to outer shortcuts.
  useEffect(() => {
    return editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        if (activePillRef.current === null) {
          return false;
        }
        event?.preventDefault();
        event?.stopPropagation();
        dismissPill();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [dismissPill, editor]);

  // Track modifier key state on the editor root (`data-link-modifier`) and handle
  // pointer/click/blur/scroll interactions.
  useEffect(() => {
    let activeRoot: HTMLElement | null = null;
    const setModifierActive = (active: boolean) => {
      if (!activeRoot) {
        return;
      }
      if (active && !props.disabled) {
        activeRoot.setAttribute("data-link-modifier", "");
      } else {
        activeRoot.removeAttribute("data-link-modifier");
      }
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      setModifierActive(isComposerLinkOpenModifier(event));
    };
    const onWindowKeyUp = (event: KeyboardEvent) => {
      setModifierActive(isComposerLinkOpenModifier(event));
    };
    const onWindowBlur = () => {
      setModifierActive(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        setModifierActive(false);
      }
    };
    const onDocumentPointerDown = (event: PointerEvent) => {
      if (activePillRef.current === null) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Node &&
        (pillRef.current?.contains(target) || activeRoot?.contains(target))
      ) {
        return;
      }
      dismissPill();
    };

    const onRootPointerMove = (event: PointerEvent) => {
      setModifierActive(isComposerLinkOpenModifier(event));
    };
    const onRootPointerDown = (event: PointerEvent) => {
      lastPointerDownRef.current = {
        pointerType: event.pointerType === "touch" ? "touch" : "mouse",
        clientY: event.clientY,
        timeStamp: event.timeStamp,
      };
    };
    const onRootMouseDown = (event: MouseEvent) => {
      if (
        props.disabled ||
        event.button !== 0 ||
        event.shiftKey ||
        event.altKey ||
        !isComposerLinkOpenModifier(event)
      ) {
        return;
      }
      if (closestComposerLinkElement(event.target) !== null) {
        // Keep the caret where it is when Cmd/Ctrl-clicking to open a link.
        event.preventDefault();
      }
    };
    const onRootClick = (event: MouseEvent) => {
      if (props.disabled || event.button !== 0 || event.shiftKey || event.altKey) {
        return;
      }
      const linkEl = closestComposerLinkElement(event.target);
      if (!linkEl) {
        if (activePillRef.current !== null) {
          dismissPill();
        }
        return;
      }

      let resolvedNodeKey: NodeKey | null = null;
      let resolvedHref: string | null = null;
      let promptText = "";
      editor.read(() => {
        promptText = $getRoot().getTextContent();
        const nearest = $getNearestNodeFromDOMNode(linkEl);
        if (nearest instanceof ComposerLinkTextNode) {
          resolvedNodeKey = nearest.getKey();
          resolvedHref = findWebLinkSpans(nearest.getTextContent())[0]?.url ?? null;
        }
      });
      if (!resolvedHref) {
        return;
      }

      if (isComposerLinkOpenModifier(event)) {
        event.preventDefault();
        event.stopPropagation();
        dismissPill();
        openLinkDirect(resolvedHref);
        return;
      }

      if (event.metaKey || event.ctrlKey || resolvedNodeKey === null) {
        return;
      }

      const domSelection = window.getSelection();
      if (
        domSelection &&
        (!domSelection.isCollapsed ||
          (domSelection.anchorNode !== null && !linkEl.contains(domSelection.anchorNode)))
      ) {
        dismissPill();
        return;
      }

      const recentPointer = lastPointerDownRef.current;
      const pointerType =
        recentPointer && event.timeStamp - recentPointer.timeStamp < 1000
          ? recentPointer.pointerType
          : "mouse";
      const clickY =
        event.clientY > 0
          ? event.clientY
          : recentPointer && event.timeStamp - recentPointer.timeStamp < 1000
            ? recentPointer.clientY
            : null;
      const anchorRect = findClickedLineFragmentRect(linkEl, clickY);

      setMousePosition(null);
      setActivePill({
        nodeKey: resolvedNodeKey,
        href: resolvedHref,
        pointerType,
        anchorRect,
        promptText,
      });
    };
    const onRootFocusOut = (event: FocusEvent) => {
      if (activePillRef.current === null) {
        return;
      }
      if (interactingWithPillRef.current) {
        queueMicrotask(() => {
          interactingWithPillRef.current = false;
        });
        return;
      }
      if (event.relatedTarget instanceof Node && pillRef.current?.contains(event.relatedTarget)) {
        return;
      }
      dismissPill();
    };
    const onRootScroll = () => {
      if (activePillRef.current !== null) {
        dismissPill();
      }
    };

    const detachRoot = (root: HTMLElement | null) => {
      if (!root) return;
      root.removeAttribute("data-link-modifier");
      root.removeEventListener("pointermove", onRootPointerMove);
      root.removeEventListener("pointerdown", onRootPointerDown);
      root.removeEventListener("mousedown", onRootMouseDown);
      root.removeEventListener("click", onRootClick);
      root.removeEventListener("focusout", onRootFocusOut);
      root.removeEventListener("scroll", onRootScroll);
    };

    const unregisterRoot = editor.registerRootListener((rootElement, prevRootElement) => {
      detachRoot(prevRootElement);
      activeRoot = rootElement;
      if (rootElement) {
        rootElement.addEventListener("pointermove", onRootPointerMove);
        rootElement.addEventListener("pointerdown", onRootPointerDown);
        rootElement.addEventListener("mousedown", onRootMouseDown);
        rootElement.addEventListener("click", onRootClick);
        rootElement.addEventListener("focusout", onRootFocusOut);
        rootElement.addEventListener("scroll", onRootScroll, { passive: true });
      }
    });

    window.addEventListener("keydown", onWindowKeyDown);
    window.addEventListener("keyup", onWindowKeyUp);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("pointerdown", onDocumentPointerDown, true);

    return () => {
      detachRoot(activeRoot);
      unregisterRoot();
      window.removeEventListener("keydown", onWindowKeyDown);
      window.removeEventListener("keyup", onWindowKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    };
  }, [dismissPill, editor, props.disabled]);

  // Compute clamped desktop pill coordinates relative to the composer wrapper.
  useLayoutEffect(() => {
    if (!visiblePill || visiblePill.pointerType === "touch") {
      return;
    }
    const containerEl = props.linkPillContainerRef?.current ?? props.editorWrapperRef.current;
    const pillEl = pillRef.current;
    if (!containerEl || !pillEl) {
      return;
    }
    const containerRect = containerEl.getBoundingClientRect();
    const pillRect = pillEl.getBoundingClientRect();
    const pillWidth = pillRect.width || 132;
    const pillHeight = pillRect.height || 30;
    const maxLeft = Math.max(8, containerRect.width - pillWidth - 8);
    const left = Math.max(8, Math.min(visiblePill.anchorRect.left - containerRect.left, maxLeft));
    const hasRoomAbove = visiblePill.anchorRect.top - pillHeight - 6 >= 8;
    const top = hasRoomAbove
      ? visiblePill.anchorRect.top - containerRect.top - pillHeight - 6
      : visiblePill.anchorRect.bottom - containerRect.top + 6;
    setMousePosition({ forPill: visiblePill, left, top });
  }, [props.editorWrapperRef, props.linkPillContainerRef, visiblePill]);

  if (!visiblePill) {
    return null;
  }

  const isTouch = visiblePill.pointerType === "touch";
  const resolvedMousePosition =
    !isTouch && mousePosition?.forPill === visiblePill ? mousePosition : null;
  const isFinePointer =
    !isTouch &&
    (typeof window === "undefined" ||
      !window.matchMedia ||
      window.matchMedia("(hover: hover) and (pointer: fine)").matches);
  const openShortcutTooltip = isFinePointer
    ? isMacPlatform(navigator.platform)
      ? "Open link (⌘ click)"
      : "Open link (Ctrl+click)"
    : undefined;

  const pillNode = (
    <div
      ref={pillRef}
      role="toolbar"
      aria-label="Link actions"
      data-composer-link-pill={isTouch ? "touch" : "mouse"}
      onPointerDown={() => {
        interactingWithPillRef.current = true;
      }}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      className={cn(
        "composer-link-pill absolute z-20 inline-flex items-center gap-px rounded-lg border border-border bg-popover p-0.5 text-popover-foreground elevate-popover select-none",
        isTouch ? "right-2 bottom-full mb-1.5" : undefined,
      )}
      style={
        isTouch
          ? undefined
          : resolvedMousePosition
            ? { left: `${resolvedMousePosition.left}px`, top: `${resolvedMousePosition.top}px` }
            : { left: "8px", top: "0px", visibility: "hidden" }
      }
    >
      <Button
        variant="ghost"
        size="xs"
        tooltip={openShortcutTooltip}
        tooltipSide="top"
        onMouseDown={(event) => event.preventDefault()}
        render={
          <ChatWebLink
            href={visiblePill.href}
            threadRef={props.threadRef}
            allowThreadNavigation={false}
            onClick={() => {
              interactingWithPillRef.current = false;
              dismissPill();
            }}
          />
        }
      >
        <ExternalLinkIcon aria-hidden="true" />
        Open
      </Button>
      <Button
        variant="ghost"
        size="xs"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          interactingWithPillRef.current = false;
          void copyWithNotice(visiblePill.href, "link address");
          dismissPill();
        }}
      >
        <CopyIcon aria-hidden="true" />
        Copy
      </Button>
    </div>
  );

  const portalTarget = props.linkPillContainerRef?.current ?? null;
  return portalTarget ? createPortal(pillNode, portalTarget) : pillNode;
}

/** The keyword as a whole word. Linear: one fixed word between boundaries. */
const WORKFLOW_KEYWORD_TOKENS_REGEX = /\bultracode\b/giu;
const WORKFLOW_KEYWORD_EXACT_REGEX = /^ultracode$/iu;
/** What `\b` above counts as a word character, under the same flags. The two
 *  transforms must agree: one that promoted a word the other demotes would
 *  trade the node back and forth without end ("éultracode"). */
const WORD_CHARACTER_REGEX = /\w/iu;

/** Whether a neighbouring node's edge is a word character, which would make
 *  the keyword part of a longer word. Both transforms ask the same. */
function $touchesWordCharacter(sibling: LexicalNode | null, edge: "end" | "start"): boolean {
  if (sibling === null || !$isTextNode(sibling)) return false;
  const text = sibling.getTextContent();
  return WORD_CHARACTER_REGEX.test(edge === "end" ? text.slice(-1) : text.slice(0, 1));
}

function ComposerKeywordHighlightPlugin(props: { enabled: boolean }) {
  const [editor] = useLexicalComposerContext();
  const enabledRef = useRef(props.enabled);
  enabledRef.current = props.enabled;

  useEffect(() => {
    const unregisterPromote = editor.registerNodeTransform(TextNode, (node) => {
      if (!enabledRef.current || node instanceof ComposerKeywordTextNode) return;
      if (node instanceof ComposerCommandTextNode || !node.isSimpleText()) return;
      const text = node.getTextContent();
      for (const match of text.matchAll(WORKFLOW_KEYWORD_TOKENS_REGEX)) {
        const start = match.index;
        const end = start + match[0].length;
        if (start === 0 && $touchesWordCharacter(node.getPreviousSibling(), "end")) continue;
        if (end === text.length && $touchesWordCharacter(node.getNextSibling(), "start")) continue;
        const parts = node.splitText(start, end);
        const token = parts[start === 0 ? 0 : 1];
        if (token === undefined) return;
        token.replace($createComposerKeywordTextNode(token.getTextContent()));
        return;
      }
    });

    const unregisterDemote = editor.registerNodeTransform(ComposerKeywordTextNode, (node) => {
      const text = node.getTextContent();
      if (
        enabledRef.current &&
        WORKFLOW_KEYWORD_EXACT_REGEX.test(text) &&
        !$touchesWordCharacter(node.getPreviousSibling(), "end") &&
        !$touchesWordCharacter(node.getNextSibling(), "start")
      ) {
        return;
      }
      node.replace($createTextNode(text));
    });

    return () => {
      unregisterPromote();
      unregisterDemote();
    };
  }, [editor]);

  // Turning highlighting on or off restyles what is already there.
  useEffect(() => {
    editor.update(() => {
      const visit = (node: LexicalNode) => {
        if ($isTextNode(node)) {
          node.markDirty();
          return;
        }
        if ($isElementNode(node)) {
          for (const child of node.getChildren()) visit(child);
        }
      };
      visit($getRoot());
    });
  }, [editor, props.enabled]);

  return null;
}

type ComposerInlineTokenNode =
  | ComposerMentionNode
  | ComposerSkillNode
  | ComposerTerminalContextNode;

function isComposerInlineTokenNode(candidate: unknown): candidate is ComposerInlineTokenNode {
  return (
    candidate instanceof ComposerMentionNode ||
    candidate instanceof ComposerSkillNode ||
    candidate instanceof ComposerTerminalContextNode
  );
}

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function terminalContextSignature(contexts: ReadonlyArray<TerminalContextDraft>): string {
  return contexts
    .map((context) =>
      [
        context.id,
        context.threadId,
        context.terminalId,
        context.terminalLabel,
        context.lineStart,
        context.lineEnd,
        context.createdAt,
        context.text,
      ].join("\u001f"),
    )
    .join("\u001e");
}

function skillSignature(skills: ReadonlyArray<ServerProviderSkill>): string {
  return skills
    .map((skill) =>
      [
        skill.name,
        skill.displayName ?? "",
        skill.shortDescription ?? "",
        skill.description ?? "",
        skill.path,
        skill.scope ?? "",
        skill.enabled ? "1" : "0",
      ].join("\u001f"),
    )
    .join("\u001e");
}

function clampExpandedCursor(value: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return value.length;
  return Math.max(0, Math.min(value.length, Math.floor(cursor)));
}

function getComposerInlineTokenTextLength(_node: ComposerInlineTokenNode): 1 {
  return 1;
}

function getComposerInlineTokenExpandedTextLength(node: ComposerInlineTokenNode): number {
  return node.getTextContentSize();
}

function getAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenTextLength(node) : 0);
}

function getExpandedAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenExpandedTextLength(node) : 0);
}

function findSelectionPointForInlineToken(
  node: ComposerInlineTokenNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "element" } | null {
  const parent = node.getParent();
  if (!parent || !$isElementNode(parent)) return null;
  const index = node.getIndexWithinParent();
  if (remainingRef.value === 0) {
    return {
      key: parent.getKey(),
      offset: index,
      type: "element",
    };
  }
  if (remainingRef.value === getComposerInlineTokenTextLength(node)) {
    return {
      key: parent.getKey(),
      offset: index + 1,
      type: "element",
    };
  }
  remainingRef.value -= getComposerInlineTokenTextLength(node);
  return null;
}

function getComposerNodeTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node.getChildren().reduce((total, child) => total + getComposerNodeTextLength(child), 0);
  }
  return 0;
}

function getComposerNodeExpandedTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenExpandedTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node
      .getChildren()
      .reduce((total, child) => total + getComposerNodeExpandedTextLength(child), 0);
  }
  return 0;
}

function getAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeTextLength(sibling);
    }
    current = nextParent;
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }
  if (isComposerInlineTokenNode(node)) {
    return getAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeTextLength(child);
    }
    return offset;
  }

  return offset;
}

function getExpandedAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeExpandedTextLength(sibling);
    }
    current = nextParent;
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }
  if (isComposerInlineTokenNode(node)) {
    return getExpandedAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeExpandedTextLength(child);
    }
    return offset;
  }

  return offset;
}

function findSelectionPointAtOffset(
  node: LexicalNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "text" | "element" } | null {
  if (isComposerInlineTokenNode(node)) {
    return findSelectionPointForInlineToken(node, remainingRef);
  }

  if ($isTextNode(node)) {
    const size = node.getTextContentSize();
    if (remainingRef.value <= size) {
      return {
        key: node.getKey(),
        offset: remainingRef.value,
        type: "text",
      };
    }
    remainingRef.value -= size;
    return null;
  }

  if ($isLineBreakNode(node)) {
    const parent = node.getParent();
    if (!parent) return null;
    const index = node.getIndexWithinParent();
    if (remainingRef.value === 0) {
      return {
        key: parent.getKey(),
        offset: index,
        type: "element",
      };
    }
    if (remainingRef.value === 1) {
      return {
        key: parent.getKey(),
        offset: index + 1,
        type: "element",
      };
    }
    remainingRef.value -= 1;
    return null;
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    for (const child of children) {
      const point = findSelectionPointAtOffset(child, remainingRef);
      if (point) {
        return point;
      }
    }
    if (remainingRef.value === 0) {
      return {
        key: node.getKey(),
        offset: children.length,
        type: "element",
      };
    }
  }

  return null;
}

function $getComposerRootLength(): number {
  const root = $getRoot();
  const children = root.getChildren();
  return children.reduce((sum, child) => sum + getComposerNodeTextLength(child), 0);
}

function $setSelectionAtComposerOffset(nextOffset: number): void {
  const root = $getRoot();
  const composerLength = $getComposerRootLength();
  const boundedOffset = Math.max(0, Math.min(nextOffset, composerLength));
  const remainingRef = { value: boundedOffset };
  const point = findSelectionPointAtOffset(root, remainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const selection = $createRangeSelection();
  selection.anchor.set(point.key, point.offset, point.type);
  selection.focus.set(point.key, point.offset, point.type);
  $setSelection(selection);
}

function $setSelectionRangeAtComposerOffsets(startOffset: number, endOffset: number): void {
  const root = $getRoot();
  const composerLength = $getComposerRootLength();
  const boundedStart = Math.max(0, Math.min(startOffset, composerLength));
  const boundedEnd = Math.max(0, Math.min(endOffset, composerLength));
  const anchorRemainingRef = { value: boundedStart };
  const focusRemainingRef = { value: boundedEnd };
  const anchorPoint = findSelectionPointAtOffset(root, anchorRemainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const focusPoint = findSelectionPointAtOffset(root, focusRemainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const selection = $createRangeSelection();
  selection.anchor.set(anchorPoint.key, anchorPoint.offset, anchorPoint.type);
  selection.focus.set(focusPoint.key, focusPoint.offset, focusPoint.type);
  $setSelection(selection);
}

function getSelectionRangeForExpandedComposerOffsets(selection: ReturnType<typeof $getSelection>): {
  start: number;
  end: number;
} | null {
  if (!$isRangeSelection(selection)) {
    return null;
  }
  const anchorNode = selection.anchor.getNode();
  const focusNode = selection.focus.getNode();
  const anchorOffset = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const focusOffset = getExpandedAbsoluteOffsetForPoint(focusNode, selection.focus.offset);
  return {
    start: Math.min(anchorOffset, focusOffset),
    end: Math.max(anchorOffset, focusOffset),
  };
}

function $selectionTouchesInlineToken(selection: ReturnType<typeof $getSelection>): boolean {
  if (!$isRangeSelection(selection)) {
    return false;
  }
  return selection.getNodes().some((node) => isComposerInlineTokenNode(node));
}

function $readSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const composerLength = $getComposerRootLength();
  return Math.max(0, Math.min(offset, composerLength));
}

function $readExpandedSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const expandedLength = $getRoot().getTextContent().length;
  return Math.max(0, Math.min(offset, expandedLength));
}

function $appendTextWithLineBreaks(parent: ElementNode, text: string): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.length > 0) {
      parent.append($createTextNode(line));
    }
    if (index < lines.length - 1) {
      parent.append($createLineBreakNode());
    }
  }
}

function $setComposerEditorPrompt(
  prompt: string,
  terminalContexts: ReadonlyArray<TerminalContextDraft>,
  skillMetadata: ReadonlyMap<string, ComposerSkillMetadata>,
): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);

  const segments = splitPromptIntoComposerSegments(prompt, terminalContexts);
  for (const segment of segments) {
    if (segment.type === "mention") {
      paragraph.append($createComposerMentionNode(segment.path));
      continue;
    }
    if (segment.type === "skill") {
      const metadata = skillMetadata.get(segment.name);
      paragraph.append(
        $createComposerSkillNode(
          segment.name,
          metadata?.label ?? formatProviderSkillDisplayName({ name: segment.name }),
          metadata?.description ?? null,
        ),
      );
      continue;
    }
    if (segment.type === "terminal-context") {
      if (segment.context) {
        paragraph.append($createComposerTerminalContextNode(segment.context));
      }
      continue;
    }
    $appendTextWithLineBreaks(paragraph, segment.text);
  }
}

function collectTerminalContextIds(node: LexicalNode): string[] {
  if (node instanceof ComposerTerminalContextNode) {
    return [node.__context.id];
  }
  if ($isElementNode(node)) {
    return node.getChildren().flatMap((child) => collectTerminalContextIds(child));
  }
  return [];
}

/** Continues or ends a numbered list at the caret. False leaves the key alone. */
function $breakNumberedListAtCaret(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return false;
  }
  const anchorNode = selection.anchor.getNode();
  const caret = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const text = $getRoot().getTextContent();
  const listBreak = resolveNumberedListBreak(
    text.slice(0, caret).split("\n").at(-1) ?? "",
    text.slice(caret).split("\n", 1)[0] ?? "",
  );
  if (!listBreak) {
    return false;
  }
  // One undo step of its own, never folded into the typing before it.
  $addUpdateTag(HISTORY_PUSH_TAG);
  if (listBreak.type === "continue") {
    selection.insertLineBreak();
    selection.insertText(listBreak.marker);
    return true;
  }
  // The line holds nothing but its marker (and spaces): clear it.
  const end = getAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  $setSelectionRangeAtComposerOffsets(end - listBreak.markerLength, end);
  const marker = $getSelection();
  if ($isRangeSelection(marker)) {
    marker.removeText();
  }
  return true;
}

export interface ComposerPromptEditorHandle {
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  /** Whether a suggestion's rest can show after the cursor; see `canShowPromptCompletion`. */
  canShowCompletion: () => boolean;
  /** Whether words are selected in the editor (a range, not a caret). */
  hasSelectedText: () => boolean;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  };
}

/** Keys the composer may claim before the editor acts on them. */
export type ComposerCommandKey =
  | "ArrowDown"
  | "ArrowUp"
  | "ArrowRight"
  | "Enter"
  | "Tab"
  | "Escape";

interface ComposerPromptEditorProps {
  value: string;
  cursor: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  skills: ReadonlyArray<ServerProviderSkill>;
  /** Command names this thread acts on — built-ins plus the selected
   *  provider's commands. The leading token is styled as a pill while it
   *  matches one of these; styling only, Enter handling lives elsewhere. */
  recognizedSlashCommands?: ReadonlyArray<string>;
  /** Tint Claude's "ultracode" where it is typed: the message will run as a
   *  workflow. Styling only. */
  highlightWorkflowKeyword?: boolean;
  /** Skill names the selected provider can resolve. Omitted means "unknown",
   *  which renders every skill chip in its normal state. */
  skillAvailability?: ComposerSkillAvailability;
  /** The thread the composer belongs to, so clicked links can open in its browser panel. */
  threadRef?: ScopedThreadRef | null;
  /** Outer relative composer container for anchoring the floating link toolbar pill. */
  linkPillContainerRef?: React.RefObject<HTMLElement | null>;
  disabled: boolean;
  placeholder: string;
  /** An agent's guess at the next message; it takes the placeholder's place. */
  suggestion?: ComposerPromptSuggestionDisplay | null;
  className?: string;
  onRemoveTerminalContext: (contextId: string) => void;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
  ) => void;
  onCommandKeyDown?: (key: ComposerCommandKey, event: KeyboardEvent) => boolean;
  /** Shift+Enter on a numbered line starts the next number. */
  continueNumberedLists?: boolean;
  onPaste: React.ClipboardEventHandler<HTMLElement>;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

function ComposerCommandKeyPlugin(props: {
  onCommandKeyDown?: (key: ComposerCommandKey, event: KeyboardEvent) => boolean;
  continueNumberedLists: boolean;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const handleCommand = (key: ComposerCommandKey, event: KeyboardEvent | null): boolean => {
      if (!props.onCommandKeyDown || !event) {
        return false;
      }
      if (key === "Enter" && (event.isComposing || event.keyCode === 229)) {
        event.stopPropagation();
        return true;
      }
      const handled = props.onCommandKeyDown(key, event);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return handled;
    };

    const unregisterArrowDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => handleCommand("ArrowDown", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterArrowUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => handleCommand("ArrowUp", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterArrowRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => handleCommand("ArrowRight", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (handleCommand("Enter", event)) {
          return true;
        }
        if (
          !props.continueNumberedLists ||
          !event?.shiftKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          !$breakNumberedListAtCaret()
        ) {
          return false;
        }
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => handleCommand("Tab", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => handleCommand("Escape", event),
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterArrowDown();
      unregisterArrowUp();
      unregisterArrowRight();
      unregisterEnter();
      unregisterTab();
      unregisterEscape();
    };
  }, [editor, props]);

  return null;
}

function ComposerInlineTokenArrowPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const unregisterLeft = editor.registerCommand(
      KEY_ARROW_LEFT_COMMAND,
      (event) => {
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          if (currentOffset <= 0) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "left")) {
            return;
          }
          nextOffset = currentOffset - 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          const composerLength = $getComposerRootLength();
          if (currentOffset >= composerLength) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "right")) {
            return;
          }
          nextOffset = currentOffset + 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    return () => {
      unregisterLeft();
      unregisterRight();
    };
  }, [editor]);

  return null;
}

function ComposerInlineTokenSelectionNormalizePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      let afterOffset: number | null = null;
      editorState.read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
        const anchorNode = selection.anchor.getNode();
        if (!isComposerInlineTokenNode(anchorNode)) return;
        if (selection.anchor.offset === 0) return;
        const beforeOffset = getAbsoluteOffsetForPoint(anchorNode, 0);
        afterOffset = beforeOffset + 1;
      });
      if (afterOffset !== null) {
        queueMicrotask(() => {
          editor.update(() => {
            $setSelectionAtComposerOffset(afterOffset!);
          });
        });
      }
    });
  }, [editor]);

  return null;
}

function ComposerInlineTokenBackspacePlugin() {
  const [editor] = useLexicalComposerContext();
  const { onRemoveTerminalContext } = use(ComposerTerminalContextActionsContext);

  useEffect(() => {
    return editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          return false;
        }

        const anchorNode = selection.anchor.getNode();
        const selectionOffset = $readSelectionOffsetFromEditorState(0);
        const removeInlineTokenNode = (candidate: unknown): boolean => {
          if (!isComposerInlineTokenNode(candidate)) {
            return false;
          }
          const tokenStart = getAbsoluteOffsetForPoint(candidate, 0);
          candidate.remove();
          if (candidate instanceof ComposerTerminalContextNode) {
            onRemoveTerminalContext(candidate.__context.id);
            $setSelectionAtComposerOffset(selectionOffset);
          } else {
            $setSelectionAtComposerOffset(tokenStart);
          }
          event?.preventDefault();
          return true;
        };
        if (removeInlineTokenNode(anchorNode)) {
          return true;
        }

        if ($isTextNode(anchorNode)) {
          if (selection.anchor.offset > 0) {
            return false;
          }
          if (removeInlineTokenNode(anchorNode.getPreviousSibling())) {
            return true;
          }
          const parent = anchorNode.getParent();
          if ($isElementNode(parent)) {
            const index = anchorNode.getIndexWithinParent();
            if (index > 0 && removeInlineTokenNode(parent.getChildAtIndex(index - 1))) {
              return true;
            }
          }
          return false;
        }

        if ($isElementNode(anchorNode)) {
          const childIndex = selection.anchor.offset - 1;
          if (childIndex >= 0 && removeInlineTokenNode(anchorNode.getChildAtIndex(childIndex))) {
            return true;
          }
        }

        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, onRemoveTerminalContext]);

  return null;
}

function ComposerNativeSpellcheckReplacementPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    // Let the browser apply spellcheck corrections (`insertReplacementText`)
    // natively instead of routing them through Lexical's controlled
    // `beforeinput` handling. A native replacement is a real Blink editing
    // command, so existing spelling markers shift instead of being wiped and
    // a re-check of the remaining text is scheduled immediately; a controlled
    // replacement is a script mutation, which Blink never re-checks until the
    // next real keystroke. Lexical absorbs the native change through its
    // MutationObserver/`input` handling, the same path as plain typing.
    //
    // Lexical's own `beforeinput` listener sits on the root element and, at
    // the target, listener registration order beats capture flags — so this
    // listener must sit on the root's parent, where the capture phase truly
    // runs first.
    const onBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (inputEvent.inputType !== "insertReplacementText") {
        return;
      }
      // Synthetic events (tests, extensions) can't trigger native editing, so
      // they must keep flowing into Lexical's controlled path.
      if (!inputEvent.isTrusted || editor.isComposing()) {
        return;
      }
      event.stopPropagation();
    };

    let activeHost: HTMLElement | null = null;
    const unregisterRootListener = editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.parentElement?.removeEventListener("beforeinput", onBeforeInput, true);
      rootElement?.parentElement?.addEventListener("beforeinput", onBeforeInput, true);
      activeHost = rootElement?.parentElement ?? null;
    });

    return () => {
      activeHost?.removeEventListener("beforeinput", onBeforeInput, true);
      unregisterRootListener();
    };
  }, [editor]);

  return null;
}

function ComposerSurroundSelectionPlugin(props: {
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  skills: ReadonlyArray<ServerProviderSkill>;
}) {
  const [editor] = useLexicalComposerContext();
  const terminalContextsRef = useRef(props.terminalContexts);
  const skillMetadataRef = useRef(skillMetadataByName(props.skills));
  const pendingSurroundSelectionRef = useRef<{
    value: string;
    expandedStart: number;
    expandedEnd: number;
  } | null>(null);
  const pendingDeadKeySelectionRef = useRef<{
    value: string;
    expandedStart: number;
    expandedEnd: number;
  } | null>(null);

  useEffect(() => {
    terminalContextsRef.current = props.terminalContexts;
  }, [props.terminalContexts]);

  useEffect(() => {
    skillMetadataRef.current = skillMetadataByName(props.skills);
  }, [props.skills]);

  const applySurroundInsertion = useEffectEvent((inputData: string): boolean => {
    const surroundCloseSymbol = SURROUND_SYMBOLS_MAP.get(inputData);
    const pendingSurroundSelection = pendingSurroundSelectionRef.current;
    if (!surroundCloseSymbol) {
      pendingSurroundSelectionRef.current = null;
      return false;
    }

    let handled = false;
    editor.update(() => {
      const selectionSnapshot =
        pendingSurroundSelection ??
        (() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || selection.isCollapsed()) {
            return null;
          }
          if ($selectionTouchesInlineToken(selection)) {
            return null;
          }
          const range = getSelectionRangeForExpandedComposerOffsets(selection);
          if (!range || range.start === range.end) {
            return null;
          }
          const value = $getRoot().getTextContent();
          if (selectionTouchesMentionBoundary(value, range.start, range.end)) {
            return null;
          }
          return {
            value,
            expandedStart: range.start,
            expandedEnd: range.end,
          };
        })();

      if (!selectionSnapshot || !surroundCloseSymbol) {
        return;
      }

      const selectedText = selectionSnapshot.value.slice(
        selectionSnapshot.expandedStart,
        selectionSnapshot.expandedEnd,
      );
      const nextValue = `${selectionSnapshot.value.slice(0, selectionSnapshot.expandedStart)}${inputData}${selectedText}${surroundCloseSymbol}${selectionSnapshot.value.slice(selectionSnapshot.expandedEnd)}`;
      $setComposerEditorPrompt(nextValue, terminalContextsRef.current, skillMetadataRef.current);
      const selectionStart = collapseExpandedComposerCursor(
        nextValue,
        selectionSnapshot.expandedStart,
      );
      $setSelectionRangeAtComposerOffsets(
        selectionStart + inputData.length,
        selectionStart + inputData.length + selectedText.length,
      );
      handled = true;
      pendingSurroundSelectionRef.current = null;
    });

    return handled;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDeadKeySelectionRef.current) {
        if (event.key === "Dead" || event.key === " " || event.code === "Space") {
          return;
        }
        pendingDeadKeySelectionRef.current = null;
      }

      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey) {
        pendingSurroundSelectionRef.current = null;
        pendingDeadKeySelectionRef.current = null;
        return;
      }

      editor.getEditorState().read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || selection.isCollapsed()) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        if ($selectionTouchesInlineToken(selection)) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const range = getSelectionRangeForExpandedComposerOffsets(selection);
        if (!range || range.start === range.end) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const value = $getRoot().getTextContent();
        if (selectionTouchesMentionBoundary(value, range.start, range.end)) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const snapshot = {
          value,
          expandedStart: range.start,
          expandedEnd: range.end,
        };
        pendingSurroundSelectionRef.current = snapshot;
        pendingDeadKeySelectionRef.current = null;
      });
    };

    const onBeforeInput = (event: InputEvent) => {
      if (
        event.inputType === "insertCompositionText" &&
        event.data === "`" &&
        BACKTICK_SURROUND_CLOSE_SYMBOL !== null &&
        pendingSurroundSelectionRef.current
      ) {
        pendingDeadKeySelectionRef.current = pendingSurroundSelectionRef.current;
        return;
      }

      if (pendingDeadKeySelectionRef.current) {
        return;
      }

      if (event.inputType === "insertCompositionText") {
        return;
      }

      if (typeof event.data !== "string") {
        pendingSurroundSelectionRef.current = null;
        return;
      }
      const inputData = event.inputType === "insertText" ? event.data : null;
      if (!inputData || inputData.length !== 1) {
        pendingSurroundSelectionRef.current = null;
        return;
      }
      if (!applySurroundInsertion(inputData)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const tryApplyDeadKeyBacktickSurround = (options?: { finalAttempt?: boolean }) => {
      queueMicrotask(() => {
        editor.update(
          () => {
            const pendingDeadKeySelection = pendingDeadKeySelectionRef.current;
            if (!pendingDeadKeySelection) {
              return;
            }

            const currentValue = $getRoot().getTextContent();
            const backtickCloseSymbol = BACKTICK_SURROUND_CLOSE_SYMBOL;
            if (backtickCloseSymbol === null) {
              pendingDeadKeySelectionRef.current = null;
              return;
            }

            const expectedResolvedValue = `${pendingDeadKeySelection.value.slice(0, pendingDeadKeySelection.expandedStart)}\`${pendingDeadKeySelection.value.slice(pendingDeadKeySelection.expandedEnd)}`;
            if (currentValue !== expectedResolvedValue) {
              if (options?.finalAttempt) {
                pendingSurroundSelectionRef.current = null;
                pendingDeadKeySelectionRef.current = null;
              }
              return;
            }

            const selectedText = pendingDeadKeySelection.value.slice(
              pendingDeadKeySelection.expandedStart,
              pendingDeadKeySelection.expandedEnd,
            );
            const replacementStart = collapseExpandedComposerCursor(
              currentValue,
              pendingDeadKeySelection.expandedStart,
            );
            $setSelectionRangeAtComposerOffsets(replacementStart, replacementStart + 1);
            const replacementSelection = $getSelection();
            if (!$isRangeSelection(replacementSelection)) {
              pendingSurroundSelectionRef.current = null;
              pendingDeadKeySelectionRef.current = null;
              return;
            }
            replacementSelection.insertText(`\`${selectedText}${backtickCloseSymbol}`);
            $setSelectionRangeAtComposerOffsets(
              replacementStart + 1,
              replacementStart + 1 + selectedText.length,
            );
            pendingSurroundSelectionRef.current = null;
            pendingDeadKeySelectionRef.current = null;
          },
          { tag: HISTORY_MERGE_TAG },
        );
      });
    };

    const onInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (
        inputEvent.inputType === "insertText" ||
        inputEvent.inputType === "insertCompositionText"
      ) {
        tryApplyDeadKeyBacktickSurround();
      }
    };

    const onCompositionEnd = () => {
      tryApplyDeadKeyBacktickSurround({ finalAttempt: true });
    };

    let activeRootElement: HTMLElement | null = null;
    const unregisterRootListener = editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.removeEventListener("keydown", onKeyDown);
      prevRootElement?.removeEventListener("beforeinput", onBeforeInput, true);
      prevRootElement?.removeEventListener("input", onInput);
      prevRootElement?.removeEventListener("compositionend", onCompositionEnd);
      rootElement?.addEventListener("keydown", onKeyDown);
      rootElement?.addEventListener("beforeinput", onBeforeInput, true);
      rootElement?.addEventListener("input", onInput);
      rootElement?.addEventListener("compositionend", onCompositionEnd);
      activeRootElement = rootElement;
    });

    return () => {
      if (activeRootElement) {
        activeRootElement.removeEventListener("keydown", onKeyDown);
        activeRootElement.removeEventListener("beforeinput", onBeforeInput, true);
        activeRootElement.removeEventListener("input", onInput);
        activeRootElement.removeEventListener("compositionend", onCompositionEnd);
      }
      unregisterRootListener();
    };
  }, [editor]);

  return null;
}

function ComposerPromptEditorInner({
  value,
  cursor,
  terminalContexts,
  skills,
  recognizedSlashCommands,
  highlightWorkflowKeyword,
  threadRef = null,
  linkPillContainerRef,
  disabled,
  placeholder,
  suggestion,
  className,
  onRemoveTerminalContext,
  onChange,
  onCommandKeyDown,
  continueNumberedLists = false,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const [editor] = useLexicalComposerContext();
  const editorWrapperRef = useRef<HTMLDivElement | null>(null);
  const onChangeRef = useRef(onChange);
  const initialCursor = clampCollapsedComposerCursor(value, cursor);
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const skillsSignature = skillSignature(skills);
  const skillsSignatureRef = useRef(skillsSignature);
  const skillMetadataRef = useRef(skillMetadataByName(skills));
  const snapshotRef = useRef({
    value,
    cursor: initialCursor,
    expandedCursor: expandCollapsedComposerCursor(value, initialCursor),
    terminalContextIds: terminalContexts.map((context) => context.id),
  });
  const isApplyingControlledUpdateRef = useRef(false);
  const terminalContextActions = useMemo(
    () => ({ onRemoveTerminalContext }),
    [onRemoveTerminalContext],
  );

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    skillMetadataRef.current = skillMetadataByName(skills);
  }, [skills]);

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  useLayoutEffect(() => {
    const normalizedCursor = clampCollapsedComposerCursor(value, cursor);
    const previousSnapshot = snapshotRef.current;
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const skillsChanged = skillsSignatureRef.current !== skillsSignature;
    if (
      previousSnapshot.value === value &&
      previousSnapshot.cursor === normalizedCursor &&
      !contextsChanged &&
      !skillsChanged
    ) {
      return;
    }

    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: expandCollapsedComposerCursor(value, normalizedCursor),
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;
    skillsSignatureRef.current = skillsSignature;

    const rootElement = editor.getRootElement();
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);
    if (previousSnapshot.value === value && !contextsChanged && !skillsChanged && !isFocused) {
      return;
    }

    isApplyingControlledUpdateRef.current = true;
    editor.update(() => {
      const shouldRewriteEditorState =
        previousSnapshot.value !== value || contextsChanged || skillsChanged;
      if (shouldRewriteEditorState) {
        $setComposerEditorPrompt(value, terminalContexts, skillMetadataRef.current);
      }
      if (shouldRewriteEditorState || isFocused) {
        $setSelectionAtComposerOffset(normalizedCursor);
      }
    });
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [cursor, editor, skillsSignature, terminalContexts, terminalContextsSignature, value]);

  const focusAt = useCallback(
    (nextCursor: number) => {
      const rootElement = editor.getRootElement();
      if (!rootElement) return;
      const boundedCursor = clampCollapsedComposerCursor(snapshotRef.current.value, nextCursor);
      rootElement.focus({ preventScroll: true });
      editor.update(() => {
        $setSelectionAtComposerOffset(boundedCursor);
      });
      snapshotRef.current = {
        value: snapshotRef.current.value,
        cursor: boundedCursor,
        expandedCursor: expandCollapsedComposerCursor(snapshotRef.current.value, boundedCursor),
        terminalContextIds: snapshotRef.current.terminalContextIds,
      };
      onChangeRef.current(
        snapshotRef.current.value,
        boundedCursor,
        snapshotRef.current.expandedCursor,
        false,
        snapshotRef.current.terminalContextIds,
      );
    },
    [editor],
  );

  const readSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  } => {
    let snapshot = snapshotRef.current;
    editor.getEditorState().read(() => {
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshot = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
    });
    snapshotRef.current = snapshot;
    return snapshot;
  }, [editor]);
  const canShowCompletion = useCallback(() => canShowPromptCompletion(editor), [editor]);
  const hasSelectedText = useCallback(
    () =>
      editor.getEditorState().read(() => {
        const selection = $getSelection();
        return $isRangeSelection(selection) && !selection.isCollapsed();
      }),
    [editor],
  );

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => {
        focusAt(snapshotRef.current.cursor);
      },
      focusAt,
      canShowCompletion,
      hasSelectedText,
      focusAtEnd: () => {
        focusAt(
          collapseExpandedComposerCursor(
            snapshotRef.current.value,
            snapshotRef.current.value.length,
          ),
        );
      },
      readSnapshot,
    }),
    [canShowCompletion, focusAt, hasSelectedText, readSnapshot],
  );

  const handleEditorChange = useCallback((editorState: EditorState) => {
    editorState.read(() => {
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      const previousSnapshot = snapshotRef.current;
      if (
        previousSnapshot.value === nextValue &&
        previousSnapshot.cursor === nextCursor &&
        previousSnapshot.expandedCursor === nextExpandedCursor &&
        previousSnapshot.terminalContextIds.length === terminalContextIds.length &&
        previousSnapshot.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      if (isApplyingControlledUpdateRef.current) {
        return;
      }
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      const cursorAdjacentToMention =
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "right");
      onChangeRef.current(
        nextValue,
        nextCursor,
        nextExpandedCursor,
        cursorAdjacentToMention,
        terminalContextIds,
      );
    });
  }, []);

  return (
    <ComposerTerminalContextActionsContext value={terminalContextActions}>
      <div ref={editorWrapperRef} className="relative">
        <PlainTextPlugin
          contentEditable={
            <ContentEditable
              className={cn(
                "block max-h-50 w-full overflow-y-auto whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground focus:outline-none sm:text-[14px]",
                // On a phone the empty box is one line tall and grows as you
                // type; the agent's suggestion (two lines and a hint) keeps
                // the taller box it is drawn over.
                suggestion ? "min-h-17.5" : "min-h-6.5 sm:min-h-17.5",
                className,
              )}
              data-testid="composer-editor"
              // Still a text box while locked (a thread moving to another
              // computer, say): Lexical drops the role and the placeholder of
              // a read-only editor with no role or name of its own, and the
              // placeholder is what tells a screen reader why it is locked.
              role="textbox"
              aria-placeholder={
                suggestion ? promptSuggestionAriaPlaceholder(suggestion.text) : placeholder
              }
              placeholder={<span />}
              // Native browser spellcheck. Blink attaches spelling markers to
              // DOM text nodes and drops every marker a script rewrite
              // touches, so two things keep the underlines stable: Lexical's
              // reconciler writes only the changed part of a text node in
              // Chromium (lexical#9354) instead of rewriting its whole value,
              // and ComposerNativeSpellcheckReplacementPlugin lets accepted
              // corrections run as native editing commands so Blink also
              // re-checks afterwards. Do not add spellcheck-attribute toggles
              // or host remounts here — Chromium schedules re-checks only for
              // real edits, so they add churn without restoring underlines.
              spellCheck={true}
              onPaste={onPaste}
            />
          }
          placeholder={
            terminalContexts.length > 0 || suggestion ? null : (
              <div className="pointer-events-none absolute inset-0 text-[16px] leading-relaxed text-muted-foreground/35 max-sm:truncate sm:text-[14px]">
                {placeholder}
              </div>
            )
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        {suggestion && terminalContexts.length === 0 ? (
          <ComposerPromptSuggestion key={suggestion.id} suggestion={suggestion} value={value} />
        ) : null}
        <OnChangePlugin onChange={handleEditorChange} />
        <ComposerCommandHighlightPlugin recognizedSlashCommands={recognizedSlashCommands ?? []} />
        <ComposerLinkPlugin
          threadRef={threadRef}
          disabled={disabled}
          editorWrapperRef={editorWrapperRef}
          linkPillContainerRef={linkPillContainerRef}
        />
        <ComposerKeywordHighlightPlugin enabled={highlightWorkflowKeyword === true} />
        <ComposerCommandKeyPlugin
          continueNumberedLists={continueNumberedLists}
          {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
        />
        <ComposerSurroundSelectionPlugin terminalContexts={terminalContexts} skills={skills} />
        <ComposerInlineTokenArrowPlugin />
        <ComposerInlineTokenSelectionNormalizePlugin />
        <ComposerInlineTokenBackspacePlugin />
        <ComposerNativeSpellcheckReplacementPlugin />
        <HistoryPlugin />
      </div>
    </ComposerTerminalContextActionsContext>
  );
}

export function ComposerPromptEditor({
  value,
  cursor,
  terminalContexts,
  skills,
  recognizedSlashCommands,
  highlightWorkflowKeyword,
  skillAvailability,
  threadRef = null,
  linkPillContainerRef,
  disabled,
  placeholder,
  suggestion,
  className,
  onRemoveTerminalContext,
  onChange,
  onCommandKeyDown,
  continueNumberedLists = false,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const initialValueRef = useRef(value);
  const initialTerminalContextsRef = useRef(terminalContexts);
  const initialSkillMetadataRef = useRef(skillMetadataByName(skills));
  const initialConfig = useMemo<InitialConfigType>(
    () => ({
      namespace: "threadlines-composer-editor",
      editable: true,
      nodes: [
        ComposerMentionNode,
        ComposerSkillNode,
        ComposerTerminalContextNode,
        ComposerCommandTextNode,
        ComposerLinkTextNode,
        ComposerKeywordTextNode,
      ],
      editorState: () => {
        $setComposerEditorPrompt(
          initialValueRef.current,
          initialTerminalContextsRef.current,
          initialSkillMetadataRef.current,
        );
      },
      onError: (error) => {
        throw error;
      },
    }),
    [],
  );

  // Decorator nodes portal into this subtree, so skill chips read availability
  // straight from context and restyle on a provider switch alone.
  return (
    <ComposerSkillAvailabilityContext value={skillAvailability ?? EMPTY_SKILL_AVAILABILITY}>
      <LexicalComposer key={COMPOSER_EDITOR_HMR_KEY} initialConfig={initialConfig}>
        <ComposerPromptEditorInner
          value={value}
          cursor={cursor}
          terminalContexts={terminalContexts}
          skills={skills}
          threadRef={threadRef}
          disabled={disabled}
          placeholder={placeholder}
          suggestion={suggestion ?? null}
          onRemoveTerminalContext={onRemoveTerminalContext}
          onChange={onChange}
          onPaste={onPaste}
          continueNumberedLists={continueNumberedLists}
          editorRef={editorRef}
          {...(linkPillContainerRef ? { linkPillContainerRef } : {})}
          {...(recognizedSlashCommands ? { recognizedSlashCommands } : {})}
          {...(highlightWorkflowKeyword !== undefined ? { highlightWorkflowKeyword } : {})}
          {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
          {...(className ? { className } : {})}
        />
      </LexicalComposer>
    </ComposerSkillAvailabilityContext>
  );
}
