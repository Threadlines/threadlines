/**
 * Bidirectional conversion between Jira Cloud Atlassian Document Format (ADF v1)
 * and Markdown.
 *
 * `adfToMarkdown` also reports `hasUnsupportedNodes`: true whenever the source
 * document contains attachments (`media`/`mediaSingle`/`mediaGroup`), tables,
 * panels, expands, mentions, smart cards, custom marks, or any unknown node
 * that editing via Markdown would overwrite or degrade. Callers use that flag
 * to keep rich bodies read-only in Threadlines and direct users to edit in Jira.
 */

export interface JiraAdfMark {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
}

export interface JiraAdfNode {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly content?: ReadonlyArray<JiraAdfNode>;
  readonly marks?: ReadonlyArray<JiraAdfMark>;
  readonly text?: string;
}

export interface JiraAdfDocument {
  readonly version: 1;
  readonly type: "doc";
  readonly content: ReadonlyArray<JiraAdfNode>;
}

export interface AdfToMarkdownResult {
  readonly markdown: string;
  readonly hasUnsupportedNodes: boolean;
}

const LOSSLESS_MARKS = new Set(["strong", "em", "code", "strike", "link"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNodes(value: unknown): ReadonlyArray<JiraAdfNode> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is JiraAdfNode => isRecord(item) && typeof item["type"] === "string",
  );
}

function asMarks(value: unknown): ReadonlyArray<JiraAdfMark> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is JiraAdfMark => isRecord(item) && typeof item["type"] === "string",
  );
}

function stringAttr(
  attrs: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | null {
  const value = attrs?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberAttr(
  attrs: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | null {
  const value = attrs?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function renderInlineMarks(
  text: string,
  marks: ReadonlyArray<JiraAdfMark>,
  state: { hasUnsupportedNodes: boolean },
): string {
  if (marks.length === 0) return text;
  if (marks.length > 1) {
    // Combined marks (e.g. bold inside a link or bold+italic) are not preserved by single-mark writer.
    state.hasUnsupportedNodes = true;
  }
  let result = text;
  let linkHref: string | null = null;
  let hasCode = false;
  let hasStrong = false;
  let hasEm = false;
  let hasStrike = false;

  for (const mark of marks) {
    if (!LOSSLESS_MARKS.has(mark.type)) {
      state.hasUnsupportedNodes = true;
    }
    switch (mark.type) {
      case "code":
        hasCode = true;
        break;
      case "strong":
        hasStrong = true;
        break;
      case "em":
        hasEm = true;
        break;
      case "strike":
        hasStrike = true;
        break;
      case "link": {
        const href = stringAttr(mark.attrs, "href");
        if (href) linkHref = href;
        break;
      }
      default:
        break;
    }
  }

  if (hasCode) {
    const ticks = result.includes("`") ? "``" : "`";
    const padded = result.startsWith("`") || result.endsWith("`") ? ` ${result} ` : result;
    result = `${ticks}${padded}${ticks}`;
  } else {
    if (hasStrike) result = `~~${result}~~`;
    if (hasEm) result = `*${result}*`;
    if (hasStrong) result = `**${result}**`;
  }
  if (linkHref) {
    result = `[${result}](${linkHref})`;
  }
  return result;
}

function renderInline(
  nodes: ReadonlyArray<JiraAdfNode>,
  state: { hasUnsupportedNodes: boolean },
): string {
  const parts: string[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        const rawText = typeof node.text === "string" ? node.text : "";
        parts.push(renderInlineMarks(rawText, asMarks(node.marks), state));
        break;
      }
      case "hardBreak":
        parts.push("  \n");
        break;
      case "mention": {
        state.hasUnsupportedNodes = true;
        const label = stringAttr(node.attrs, "text") ?? stringAttr(node.attrs, "id") ?? "@user";
        parts.push(label.startsWith("@") ? label : `@${label}`);
        break;
      }
      case "emoji": {
        state.hasUnsupportedNodes = true;
        parts.push(stringAttr(node.attrs, "text") ?? stringAttr(node.attrs, "shortName") ?? "");
        break;
      }
      case "inlineCard": {
        state.hasUnsupportedNodes = true;
        const url = stringAttr(node.attrs, "url");
        if (url) parts.push(`[${url}](${url})`);
        break;
      }
      case "status": {
        state.hasUnsupportedNodes = true;
        const label = stringAttr(node.attrs, "text") ?? "STATUS";
        parts.push(`\`${label}\``);
        break;
      }
      case "date": {
        state.hasUnsupportedNodes = true;
        const rawTs = stringAttr(node.attrs, "timestamp");
        const parsed = rawTs ? Number(rawTs) : Number.NaN;
        if (Number.isFinite(parsed)) {
          parts.push(new Date(parsed).toISOString().slice(0, 10));
        } else if (rawTs) {
          parts.push(rawTs);
        }
        break;
      }
      case "media":
      case "mediaInline": {
        state.hasUnsupportedNodes = true;
        const alt = stringAttr(node.attrs, "alt");
        parts.push(alt ? `*[Attachment: ${alt}]*` : "*[Attachment]*");
        break;
      }
      default: {
        state.hasUnsupportedNodes = true;
        const nested = asNodes(node.content);
        if (nested.length > 0) {
          parts.push(renderInline(nested, state));
        } else if (typeof node.text === "string") {
          parts.push(node.text);
        }
        break;
      }
    }
  }
  return parts.join("");
}

function renderTable(node: JiraAdfNode, state: { hasUnsupportedNodes: boolean }): string {
  state.hasUnsupportedNodes = true;
  const rows = asNodes(node.content).filter((child) => child.type === "tableRow");
  if (rows.length === 0) return "";
  const renderedRows: string[][] = [];
  for (const row of rows) {
    const cells = asNodes(row.content).filter(
      (cell) => cell.type === "tableHeader" || cell.type === "tableCell",
    );
    renderedRows.push(
      cells.map((cell) =>
        renderBlocks(asNodes(cell.content), state, 0)
          .replace(/\n+/gu, " ")
          .replace(/[\\|]/gu, (char) => `\\${char}`)
          .trim(),
      ),
    );
  }
  const colCount = Math.max(...renderedRows.map((row) => row.length), 1);
  const pad = (row: string[]) => Array.from({ length: colCount }, (_, index) => row[index] ?? "");
  const header = pad(renderedRows[0] ?? []);
  const separator = Array.from({ length: colCount }, () => "---");
  const body = renderedRows.slice(1).map(pad);
  return [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function renderList(
  node: JiraAdfNode,
  ordered: boolean,
  state: { hasUnsupportedNodes: boolean },
  depth: number,
): string {
  const indent = "  ".repeat(depth);
  const startOrder = ordered ? (numberAttr(node.attrs, "order") ?? 1) : 1;
  const items = asNodes(node.content).filter((child) => child.type === "listItem");
  const lines: string[] = [];

  items.forEach((item, index) => {
    const bullet = ordered ? `${startOrder + index}.` : "-";
    const children = asNodes(item.content);
    if (children.length === 0) {
      lines.push(`${indent}${bullet}`);
      return;
    }
    if (depth > 0 || children.length > 1) {
      // Nested or multi-block list items are not losslessly reconstructed by our simple writer.
      if (children.some((child) => child.type !== "paragraph")) {
        state.hasUnsupportedNodes = true;
      }
    }
    const first = children[0]!;
    const firstText =
      first.type === "paragraph"
        ? renderInline(asNodes(first.content), state).trimEnd()
        : renderBlock(first, state, depth + 1);
    lines.push(`${indent}${bullet} ${firstText}`);
    for (const rest of children.slice(1)) {
      if (rest.type === "bulletList") {
        lines.push(renderList(rest, false, state, depth + 1));
      } else if (rest.type === "orderedList") {
        lines.push(renderList(rest, true, state, depth + 1));
      } else {
        const rendered = renderBlock(rest, state, depth + 1);
        if (rendered) {
          lines.push(
            rendered
              .split("\n")
              .map((line) => `${indent}  ${line}`)
              .join("\n"),
          );
        }
      }
    }
  });

  return lines.join("\n");
}

function renderBlock(
  node: JiraAdfNode,
  state: { hasUnsupportedNodes: boolean },
  depth: number,
): string {
  switch (node.type) {
    case "paragraph":
      return renderInline(asNodes(node.content), state);
    case "heading": {
      const level = Math.min(6, Math.max(1, Math.round(numberAttr(node.attrs, "level") ?? 1)));
      const text = renderInline(asNodes(node.content), state).trim();
      return `${"#".repeat(level)} ${text}`;
    }
    case "bulletList":
      return renderList(node, false, state, depth);
    case "orderedList":
      return renderList(node, true, state, depth);
    case "codeBlock": {
      const language = stringAttr(node.attrs, "language") ?? "";
      const code = asNodes(node.content)
        .map((child) => (typeof child.text === "string" ? child.text : ""))
        .join("");
      const fence = code.includes("```") ? "~~~~" : "```";
      return `${fence}${language}\n${code}\n${fence}`;
    }
    case "blockquote": {
      const inner = renderBlocks(asNodes(node.content), state, depth);
      return inner
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n");
    }
    case "rule":
      return "---";
    case "table":
      return renderTable(node, state);
    case "panel": {
      state.hasUnsupportedNodes = true;
      const panelType = stringAttr(node.attrs, "panelType");
      const inner = renderBlocks(asNodes(node.content), state, depth);
      const header = panelType ? `> **${panelType.toUpperCase()}**\n` : "";
      return `${header}${inner
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n")}`;
    }
    case "expand":
    case "nestedExpand": {
      state.hasUnsupportedNodes = true;
      const title = stringAttr(node.attrs, "title");
      const inner = renderBlocks(asNodes(node.content), state, depth);
      const header = title ? `> **${title}**\n` : "";
      return `${header}${inner
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n")}`;
    }
    case "taskList": {
      state.hasUnsupportedNodes = true;
      return asNodes(node.content)
        .map((item) => {
          const checked = stringAttr(item.attrs, "state")?.toUpperCase() === "DONE";
          const text = renderInline(asNodes(item.content), state).trim();
          return `- [${checked ? "x" : " "}] ${text}`;
        })
        .join("\n");
    }
    case "decisionList": {
      state.hasUnsupportedNodes = true;
      return asNodes(node.content)
        .map((item) => `- Decision: ${renderInline(asNodes(item.content), state).trim()}`)
        .join("\n");
    }
    case "mediaSingle":
    case "mediaGroup": {
      state.hasUnsupportedNodes = true;
      const mediaChildren = asNodes(node.content);
      const labels = mediaChildren.map((child) => {
        const alt = stringAttr(child.attrs, "alt");
        return alt ? `*[Attachment: ${alt}]*` : "*[Attachment]*";
      });
      return labels.length > 0 ? labels.join("\n") : "*[Attachment]*";
    }
    case "blockCard":
    case "embedCard": {
      state.hasUnsupportedNodes = true;
      const url = stringAttr(node.attrs, "url");
      return url ? `[${url}](${url})` : "";
    }
    default: {
      state.hasUnsupportedNodes = true;
      const nested = asNodes(node.content);
      if (nested.length > 0) {
        return renderBlocks(nested, state, depth);
      }
      return typeof node.text === "string" ? node.text : "";
    }
  }
}

function renderBlocks(
  nodes: ReadonlyArray<JiraAdfNode>,
  state: { hasUnsupportedNodes: boolean },
  depth: number,
): string {
  return nodes
    .map((node) => renderBlock(node, state, depth))
    .filter((block) => block.length > 0)
    .join("\n\n");
}

interface NormalizedInlineToken {
  readonly type: "text" | "hardBreak";
  readonly text?: string;
  readonly marks?: readonly string[];
}

interface NormalizedBlockNode {
  readonly type: string;
  readonly attr?: string;
  readonly text?: string;
  readonly inline?: readonly NormalizedInlineToken[];
  readonly blocks?: readonly NormalizedBlockNode[];
}

function canonicalMarkKey(mark: JiraAdfMark): string {
  if (mark.type === "link") {
    return `link:${stringAttr(mark.attrs, "href") ?? ""}`;
  }
  return mark.type;
}

function normalizeInlineNodes(nodes: ReadonlyArray<JiraAdfNode>): readonly NormalizedInlineToken[] {
  const tokens: NormalizedInlineToken[] = [];
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      tokens.push({ type: "hardBreak" });
      continue;
    }
    if (node.type !== "text") {
      return [{ type: "text", text: `__unsupported:${node.type}` }];
    }
    const text = typeof node.text === "string" ? node.text : "";
    if (text.length === 0) continue;
    const marks = asMarks(node.marks).map(canonicalMarkKey).toSorted();
    const prev = tokens[tokens.length - 1];
    if (
      prev &&
      prev.type === "text" &&
      prev.marks?.length === marks.length &&
      prev.marks.every((m, idx) => m === marks[idx])
    ) {
      tokens[tokens.length - 1] = {
        type: "text",
        text: `${prev.text ?? ""}${text}`,
        marks,
      };
    } else {
      tokens.push({ type: "text", text, marks });
    }
  }
  return tokens;
}

function normalizeBlockNodes(nodes: ReadonlyArray<JiraAdfNode>): readonly NormalizedBlockNode[] {
  const result: NormalizedBlockNode[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "paragraph": {
        const inline = normalizeInlineNodes(asNodes(node.content));
        if (inline.length === 0) continue;
        result.push({ type: "paragraph", inline });
        break;
      }
      case "heading": {
        const level = Math.min(6, Math.max(1, Math.round(numberAttr(node.attrs, "level") ?? 1)));
        result.push({
          type: "heading",
          attr: String(level),
          inline: normalizeInlineNodes(asNodes(node.content)),
        });
        break;
      }
      case "codeBlock": {
        const language = stringAttr(node.attrs, "language") ?? "";
        const text = asNodes(node.content)
          .map((child) => (typeof child.text === "string" ? child.text : ""))
          .join("");
        result.push({ type: "codeBlock", attr: language, text });
        break;
      }
      case "blockquote":
        result.push({ type: "blockquote", blocks: normalizeBlockNodes(asNodes(node.content)) });
        break;
      case "bulletList":
        result.push({
          type: "bulletList",
          blocks: asNodes(node.content).map((item) => ({
            type: item.type,
            blocks: normalizeBlockNodes(asNodes(item.content)),
          })),
        });
        break;
      case "orderedList": {
        const order = Math.round(numberAttr(node.attrs, "order") ?? 1);
        result.push({
          type: "orderedList",
          attr: String(order),
          blocks: asNodes(node.content).map((item) => ({
            type: item.type,
            blocks: normalizeBlockNodes(asNodes(item.content)),
          })),
        });
        break;
      }
      case "rule":
        result.push({ type: "rule" });
        break;
      default:
        result.push({ type: `__unsupported:${node.type}` });
        break;
    }
  }
  return result;
}

function areAdfDocsStructurallyEqual(
  original: JiraAdfNode,
  roundTripped: JiraAdfDocument,
): boolean {
  const left = normalizeBlockNodes(asNodes(original.content));
  const right = normalizeBlockNodes(roundTripped.content);
  return JSON.stringify(left) === JSON.stringify(right);
}

export function adfToMarkdown(doc: unknown): AdfToMarkdownResult {
  if (doc === null || doc === undefined) {
    return { markdown: "", hasUnsupportedNodes: false };
  }
  if (typeof doc === "string") {
    return { markdown: doc, hasUnsupportedNodes: false };
  }
  if (!isRecord(doc) || doc["type"] !== "doc") {
    return { markdown: "", hasUnsupportedNodes: true };
  }
  const state = { hasUnsupportedNodes: false };
  const markdown = renderBlocks(asNodes(doc["content"]), state, 0);
  // Guarantee lossless round-trip: if converting the rendered Markdown back to
  // ADF alters any node or mark (e.g. literal `**draft**` text or nested marks),
  // protect the body from destructive Markdown edits.
  if (!state.hasUnsupportedNodes) {
    const reparsed = markdownToAdf(markdown);
    if (!areAdfDocsStructurallyEqual(doc as unknown as JiraAdfNode, reparsed)) {
      state.hasUnsupportedNodes = true;
    }
  }
  return {
    markdown,
    hasUnsupportedNodes: state.hasUnsupportedNodes,
  };
}

function parseInlineMarkdown(text: string): ReadonlyArray<JiraAdfNode> {
  const nodes: JiraAdfNode[] = [];
  const pattern =
    /(`[^`]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*]+)\*|(https?:\/\/[^\s<>()]+))/gu;

  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push({ type: "text", text: text.slice(lastIndex, start) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      const code = token.slice(1, -1);
      if (code.length > 0) {
        nodes.push({ type: "text", text: code, marks: [{ type: "code" }] });
      }
    } else if (match[2] !== undefined && match[3] !== undefined) {
      nodes.push({
        type: "text",
        text: match[2],
        marks: [{ type: "link", attrs: { href: match[3] } }],
      });
    } else if (match[4] !== undefined) {
      nodes.push({ type: "text", text: match[4], marks: [{ type: "strong" }] });
    } else if (match[5] !== undefined) {
      nodes.push({ type: "text", text: match[5], marks: [{ type: "strike" }] });
    } else if (match[6] !== undefined) {
      nodes.push({ type: "text", text: match[6], marks: [{ type: "em" }] });
    } else if (match[7] !== undefined) {
      nodes.push({
        type: "text",
        text: match[7],
        marks: [{ type: "link", attrs: { href: match[7] } }],
      });
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: "text", text: text.slice(lastIndex) });
  }
  return nodes;
}

function paragraphNode(lines: ReadonlyArray<string>): JiraAdfNode {
  const content: JiraAdfNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) {
      content.push({ type: "hardBreak" });
    }
    content.push(...parseInlineMarkdown(line));
  });
  return {
    type: "paragraph",
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}

function matchFenceOpening(
  line: string,
): { readonly fenceChar: string; readonly fenceLen: number; readonly language: string } | null {
  const match = /^(`{3,}|~{3,})\s*([^\s`~]*).*$/u.exec(line.trim());
  if (!match) return null;
  const fence = match[1]!;
  return {
    fenceChar: fence[0]!,
    fenceLen: fence.length,
    language: match[2]?.trim() ?? "",
  };
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    matchFenceOpening(line) !== null ||
    /^(?:---+|\*\*\*+|___+)\s*$/u.test(trimmed) ||
    /^#{1,6}\s+/u.test(line) ||
    /^>\s?/u.test(line) ||
    /^\s*[-*+]\s+/u.test(line) ||
    /^\s*\d+\.\s+/u.test(line)
  );
}

export function markdownToAdf(markdown: string): JiraAdfDocument {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  if (normalized.trim().length === 0) {
    return { version: 1, type: "doc", content: [] };
  }

  const lines = normalized.split("\n");
  const blocks: JiraAdfNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    // Fenced code block (``` or ~~~), allowing optional trailing info string metadata.
    const fence = matchFenceOpening(line);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? "";
        const closeRe = new RegExp(`^${fence.fenceChar}{${fence.fenceLen},}\\s*$`, "u");
        if (closeRe.test(candidate.trim())) {
          index += 1;
          break;
        }
        codeLines.push(candidate);
        index += 1;
      }
      blocks.push({
        type: "codeBlock",
        ...(fence.language ? { attrs: { language: fence.language } } : {}),
        content: [{ type: "text", text: codeLines.join("\n") }],
      });
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/u.test(line.trim())) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.*)$/u.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim();
      blocks.push({
        type: "heading",
        attrs: { level },
        content: parseInlineMarkdown(text),
      });
      index += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/u.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^>\s?/u.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^>\s?/u, ""));
        index += 1;
      }
      const nested = markdownToAdf(quoteLines.join("\n"));
      blocks.push({
        type: "blockquote",
        content: nested.content.length > 0 ? nested.content : [paragraphNode([""])],
      });
      continue;
    }

    // Bullet list
    if (/^\s*[-*+]\s+/u.test(line)) {
      const items: JiraAdfNode[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/u.test(lines[index] ?? "")) {
        const text = (lines[index] ?? "").replace(/^\s*[-*+]\s+/u, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdown(text) }],
        });
        index += 1;
      }
      blocks.push({ type: "bulletList", content: items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/u.test(line)) {
      const items: JiraAdfNode[] = [];
      while (index < lines.length && /^\s*\d+\.\s+/u.test(lines[index] ?? "")) {
        const text = (lines[index] ?? "").replace(/^\s*\d+\.\s+/u, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdown(text) }],
        });
        index += 1;
      }
      blocks.push({ type: "orderedList", content: items });
      continue;
    }

    // Plain paragraph (always consumes at least the current line so progress is guaranteed)
    const paraLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (paraLines.length > 0 && isBlockStarter(current)) {
        break;
      }
      paraLines.push(current);
      index += 1;
    }
    blocks.push(paragraphNode(paraLines));
  }

  return {
    version: 1,
    type: "doc",
    content: blocks,
  };
}
