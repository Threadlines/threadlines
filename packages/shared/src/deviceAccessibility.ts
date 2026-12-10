/**
 * Accessibility tree parsing shared between the Device tab's live overlay,
 * UI-tree composer attachments, and the `device_elements` MCP tool.
 *
 * serve-sim returns a nested tree (`/vendor/serve-sim/helper/<udid>/ax`);
 * serve-emu returns a flat node list (`/vendor/serve-emu/api/accessibility`).
 *
 * Two views are derived from the same raw payloads:
 * - Tree snapshots (`parseIosAxTree`, `parseAndroidAxTree`): preserve depth,
 *   meaningful containers (such as scrollable lists or nodes with resource IDs),
 *   and truthful `totalCount` / `truncated` metadata for agents and text exports.
 * - Overlay elements (`flattenIosAxTree`, `parseAndroidAxNodes`): compact
 *   hit-test list excluding whole-screen containers so hover/tap targets land on
 *   controls instead of full-screen wrappers.
 */

export interface DeviceAxBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DeviceAxElement {
  readonly id: string;
  /** What VoiceOver or TalkBack reads; empty for an unlabeled control. */
  readonly label: string;
  /** `Button`, `StaticText`, `TextView`… */
  readonly role: string;
  /** 0..1 of the screen as the user sees it, on both axes. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Raw pixel/point bounds from the platform tree when available. */
  readonly bounds?: DeviceAxBounds;
  /** Android resourceId / viewIdResourceName or iOS AXUniqueId. */
  readonly resourceId?: string;
  /** Android text or iOS AXValue / AXTitle when present. */
  readonly text?: string;
  /** Android contentDescription when present. */
  readonly contentDescription?: string;
  /** Full Android widget className (e.g. `android.widget.Button`). */
  readonly className?: string;
  readonly clickable?: boolean;
  readonly enabled?: boolean;
  readonly focused?: boolean;
  readonly scrollable?: boolean;
  readonly checked?: boolean;
}

export interface DeviceAxNode extends DeviceAxElement {
  /** Nesting depth in the platform accessibility tree (0 when root/flat). */
  readonly depth: number;
}

export interface DeviceAxTreeSnapshot {
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly nodes: ReadonlyArray<DeviceAxNode>;
  /** Total meaningful nodes discovered before applying `limit`. */
  readonly totalCount: number;
  readonly truncated: boolean;
}

/** Default ceiling for the live overlay hit-test list; a runaway tree stops here. */
export const DEVICE_AX_ELEMENT_LIMIT = 500;
/** Default ceiling for full tree snapshots (UI-tree attachments and `device_elements`). */
export const DEVICE_AX_TREE_LIMIT = 2_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const numberOr = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const optionalBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

function extractIosMetadata(node: Record<string, unknown>, rawBounds: DeviceAxBounds) {
  const resourceId = nonEmptyString(node.AXUniqueId);
  const label = typeof node.AXLabel === "string" ? node.AXLabel : "";
  const title = nonEmptyString(node.AXTitle);
  const value =
    typeof node.AXValue === "string"
      ? nonEmptyString(node.AXValue)
      : typeof node.AXValue === "number"
        ? String(node.AXValue)
        : undefined;
  const text = value ?? (title && title !== label ? title : undefined);
  const enabled = optionalBool(node.enabled);
  const focused = optionalBool(node.focused);
  const role = typeof node.type === "string" ? node.type : "";
  const scrollable =
    optionalBool(node.scrollable) ??
    (role === "ScrollView" || role === "Table" || role === "Collection" ? true : undefined);
  return {
    label: label || title || "",
    role,
    bounds: rawBounds,
    ...(resourceId !== undefined ? { resourceId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(focused !== undefined ? { focused } : {}),
    ...(scrollable !== undefined ? { scrollable } : {}),
  };
}

function extractAndroidMetadata(node: Record<string, unknown>, rawBounds: DeviceAxBounds) {
  const text = typeof node.text === "string" ? node.text : "";
  const contentDescription =
    typeof node.contentDescription === "string" ? node.contentDescription : "";
  const label = text || contentDescription;
  const className = nonEmptyString(node.className);
  const role = className ? (className.split(".").at(-1) ?? "") : "";
  const resourceId =
    nonEmptyString(node.resourceId) ??
    nonEmptyString(node.viewIdResourceName) ??
    nonEmptyString(node.viewId);
  const clickable = optionalBool(node.clickable);
  const enabled = optionalBool(node.enabled);
  const focused = optionalBool(node.focused);
  const scrollable = optionalBool(node.scrollable);
  const checked = optionalBool(node.checked);
  return {
    label,
    role,
    bounds: rawBounds,
    ...(resourceId !== undefined ? { resourceId } : {}),
    ...(text.length > 0 ? { text } : {}),
    ...(contentDescription.length > 0 ? { contentDescription } : {}),
    ...(className !== undefined ? { className } : {}),
    ...(clickable !== undefined ? { clickable } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(focused !== undefined ? { focused } : {}),
    ...(scrollable !== undefined ? { scrollable } : {}),
    ...(checked !== undefined ? { checked } : {}),
  };
}

/**
 * Full iOS accessibility tree preserving depth, containers with identity or
 * semantic roles, and truthful `totalCount` / `truncated` metadata.
 */
export function parseIosAxTree(
  roots: ReadonlyArray<unknown>,
  options?: { readonly limit?: number },
): DeviceAxTreeSnapshot {
  const limit = Math.max(1, options?.limit ?? DEVICE_AX_TREE_LIMIT);
  const first = roots[0];
  const rootFrame = isRecord(first) && isRecord(first.frame) ? first.frame : null;
  const screenWidth = Math.max(1, numberOr(rootFrame?.width, 1));
  const screenHeight = Math.max(1, numberOr(rootFrame?.height, 1));
  const nodes: DeviceAxNode[] = [];
  const ids = new Set<string>();
  let totalCount = 0;

  const visit = (node: unknown, path: string, depth: number) => {
    if (!isRecord(node) || !isRecord(node.frame)) return;
    const frame = node.frame;
    const rawX = numberOr(frame.x, 0);
    const rawY = numberOr(frame.y, 0);
    const rawWidth = numberOr(frame.width, 0);
    const rawHeight = numberOr(frame.height, 0);
    const meta = extractIosMetadata(node, {
      x: rawX,
      y: rawY,
      width: rawWidth,
      height: rawHeight,
    });
    const hasMeaning =
      meta.label.length > 0 ||
      meta.resourceId !== undefined ||
      meta.text !== undefined ||
      meta.role.length > 0;
    if (rawWidth > 0 && rawHeight > 0 && hasMeaning) {
      totalCount += 1;
      if (nodes.length < limit) {
        const unique = meta.resourceId ?? path;
        const id = ids.has(unique) ? `${unique}@${path}` : unique;
        ids.add(id);
        nodes.push({
          id,
          depth,
          ...meta,
          x: rawX / screenWidth,
          y: rawY / screenHeight,
          width: rawWidth / screenWidth,
          height: rawHeight / screenHeight,
        });
      }
    }
    const children = Array.isArray(node.children) ? node.children : [];
    children.forEach((child, index) => visit(child, `${path}.${index}`, depth + 1));
  };

  roots.forEach((root, index) => visit(root, String(index), 0));
  return {
    screenWidth,
    screenHeight,
    nodes,
    totalCount,
    truncated: totalCount > nodes.length,
  };
}

/**
 * Full Android accessibility snapshot preserving containers with resource IDs,
 * scrollables, checkables, focusables, and truthful `totalCount` / `truncated`.
 */
export function parseAndroidAxTree(
  rawNodes: ReadonlyArray<unknown>,
  options?: { readonly limit?: number },
): DeviceAxTreeSnapshot {
  const limit = Math.max(1, options?.limit ?? DEVICE_AX_TREE_LIMIT);
  const withBounds = rawNodes.filter(
    (node): node is Record<string, unknown> & { bounds: Record<string, unknown> } =>
      isRecord(node) && isRecord(node.bounds),
  );
  const root = withBounds[0]?.bounds;
  const screenWidth = Math.max(1, numberOr(root?.right, 1));
  const screenHeight = Math.max(1, numberOr(root?.bottom, 1));
  const nodes: DeviceAxNode[] = [];
  let totalCount = 0;

  for (let index = 0; index < withBounds.length; index += 1) {
    const node = withBounds[index]!;
    const left = numberOr(node.bounds.left, 0);
    const top = numberOr(node.bounds.top, 0);
    const right = numberOr(node.bounds.right, left);
    const bottom = numberOr(node.bounds.bottom, top);
    const rawWidth = right - left;
    const rawHeight = bottom - top;
    if (rawWidth <= 0 || rawHeight <= 0) continue;
    const meta = extractAndroidMetadata(node, {
      x: left,
      y: top,
      width: rawWidth,
      height: rawHeight,
    });
    const interactive =
      meta.clickable === true ||
      meta.scrollable === true ||
      meta.focused === true ||
      meta.checked !== undefined ||
      node.checkable === true ||
      node.focusable === true;
    const hasIdentity =
      meta.label.length > 0 || meta.resourceId !== undefined || meta.text !== undefined;
    // Skip pure anonymous layout containers (root frame or unnamed ViewGroup wrappers)
    // unless they carry a resource ID, label, or interactive/scrollable capability.
    if (!hasIdentity && !interactive) continue;
    totalCount += 1;
    if (nodes.length < limit) {
      const depth =
        typeof node.depth === "number" && Number.isInteger(node.depth) && node.depth >= 0
          ? node.depth
          : index === 0
            ? 0
            : 1;
      nodes.push({
        id: `${index}:${typeof node.id === "string" || typeof node.id === "number" ? node.id : ""}`,
        depth,
        ...meta,
        x: left / screenWidth,
        y: top / screenHeight,
        width: rawWidth / screenWidth,
        height: rawHeight / screenHeight,
      });
    }
  }

  return {
    screenWidth,
    screenHeight,
    nodes,
    totalCount,
    truncated: totalCount > nodes.length,
  };
}

/** serve-sim's tree, in points of the first root's frame, flattened for overlay hit-testing. Whole-screen containers are left out. */
export function flattenIosAxTree(roots: ReadonlyArray<unknown>): ReadonlyArray<DeviceAxElement> {
  const first = roots[0];
  const rootFrame = isRecord(first) && isRecord(first.frame) ? first.frame : null;
  const screenWidth = Math.max(1, numberOr(rootFrame?.width, 1));
  const screenHeight = Math.max(1, numberOr(rootFrame?.height, 1));
  const elements: DeviceAxElement[] = [];
  const ids = new Set<string>();
  const visit = (node: unknown, path: string) => {
    if (elements.length >= DEVICE_AX_ELEMENT_LIMIT || !isRecord(node) || !isRecord(node.frame)) {
      return;
    }
    const frame = node.frame;
    const rawX = numberOr(frame.x, 0);
    const rawY = numberOr(frame.y, 0);
    const width = numberOr(frame.width, 0);
    const height = numberOr(frame.height, 0);
    const coversScreen =
      Math.abs(width - screenWidth) < 0.5 && Math.abs(height - screenHeight) < 0.5;
    if (!coversScreen && width > 0 && height > 0) {
      const meta = extractIosMetadata(node, { x: rawX, y: rawY, width, height });
      // iOS can give a widget and its app's icon the same id.
      const unique = meta.resourceId ?? path;
      const id = ids.has(unique) ? `${unique}@${path}` : unique;
      ids.add(id);
      elements.push({
        id,
        ...meta,
        x: rawX / screenWidth,
        y: rawY / screenHeight,
        width: width / screenWidth,
        height: height / screenHeight,
      });
    }
    const children = Array.isArray(node.children) ? node.children : [];
    children.forEach((child, index) => visit(child, `${path}.${index}`));
  };
  roots.forEach((root, index) => visit(root, String(index)));
  return elements;
}

/** serve-emu's node list, in pixels of the first node's bounds, for overlay hit-testing. Unlabeled, unclickable nodes and near-full-screen wrappers are left out. */
export function parseAndroidAxNodes(nodes: ReadonlyArray<unknown>): ReadonlyArray<DeviceAxElement> {
  const withBounds = nodes.filter(
    (node): node is Record<string, unknown> & { bounds: Record<string, unknown> } =>
      isRecord(node) && isRecord(node.bounds),
  );
  const root = withBounds[0]?.bounds;
  const screenWidth = Math.max(1, numberOr(root?.right, 1));
  const screenHeight = Math.max(1, numberOr(root?.bottom, 1));
  const elements: DeviceAxElement[] = [];
  for (
    let index = 1;
    index < withBounds.length && elements.length < DEVICE_AX_ELEMENT_LIMIT;
    index += 1
  ) {
    const node = withBounds[index]!;
    const left = numberOr(node.bounds.left, 0);
    const top = numberOr(node.bounds.top, 0);
    const right = numberOr(node.bounds.right, left);
    const bottom = numberOr(node.bounds.bottom, top);
    const rawWidth = right - left;
    const rawHeight = bottom - top;
    const width = rawWidth / screenWidth;
    const height = rawHeight / screenHeight;
    if (width <= 0 || height <= 0 || (width >= 0.95 && height >= 0.9)) continue;
    const meta = extractAndroidMetadata(node, {
      x: left,
      y: top,
      width: rawWidth,
      height: rawHeight,
    });
    if (!meta.label && meta.clickable !== true) continue;
    elements.push({
      // Node ids are not promised unique; the position in the list is.
      id: `${index - 1}:${typeof node.id === "string" || typeof node.id === "number" ? node.id : ""}`,
      ...meta,
      x: left / screenWidth,
      y: top / screenHeight,
      width,
      height,
    });
  }
  return elements;
}

/** The smallest element under a point (0..1 of the screen), the one a finger there would hit. */
export function deviceAxElementAt(
  elements: ReadonlyArray<DeviceAxElement>,
  x: number,
  y: number,
): DeviceAxElement | null {
  let best: DeviceAxElement | null = null;
  for (const element of elements) {
    if (
      x < element.x ||
      y < element.y ||
      x > element.x + element.width ||
      y > element.y + element.height
    )
      continue;
    if (!best || element.width * element.height < best.width * best.height) best = element;
  }
  return best;
}

/** Filters an accessibility snapshot by case-insensitive substring across label, role, resourceId, text, and className. */
export function filterDeviceAxSnapshot(
  snapshot: DeviceAxTreeSnapshot,
  options?: { readonly search?: string | undefined; readonly limit?: number | undefined },
): DeviceAxTreeSnapshot {
  const query = options?.search?.trim().toLowerCase() ?? "";
  const limit = Math.max(1, options?.limit ?? DEVICE_AX_TREE_LIMIT);
  const matching =
    query.length === 0
      ? snapshot.nodes
      : snapshot.nodes.filter((node) => {
          const haystacks = [
            node.label,
            node.role,
            node.resourceId,
            node.text,
            node.contentDescription,
            node.className,
          ];
          return haystacks.some((field) => field?.toLowerCase().includes(query) === true);
        });
  const sliced = matching.length > limit ? matching.slice(0, limit) : matching;
  return {
    screenWidth: snapshot.screenWidth,
    screenHeight: snapshot.screenHeight,
    nodes: sliced,
    totalCount: query.length === 0 ? snapshot.totalCount : matching.length,
    truncated: sliced.length < matching.length || snapshot.truncated,
  };
}

/** Formats an accessibility tree snapshot into compact plain text for composer attachments and tool output. */
export function formatDeviceAxTreeText(
  snapshot: DeviceAxTreeSnapshot,
  header?: {
    readonly deviceName?: string;
    readonly platform?: string;
    readonly version?: string;
    readonly appId?: string | null;
  },
): string {
  const lines: string[] = [];
  if (header?.deviceName) {
    const parts = [
      header.deviceName,
      header.version ? `(${header.version})` : null,
      header.appId ? `app=${header.appId}` : null,
      `screen=${Math.round(snapshot.screenWidth)}x${Math.round(snapshot.screenHeight)}`,
    ].filter(Boolean);
    lines.push(parts.join(" "));
  }
  lines.push(
    snapshot.truncated
      ? `Elements: showing ${snapshot.nodes.length} of ${snapshot.totalCount} (truncated)`
      : `Elements: ${snapshot.nodes.length}`,
  );
  if (snapshot.nodes.length > 0) lines.push("");
  for (const node of snapshot.nodes) {
    const indent = "  ".repeat(Math.min(node.depth, 24));
    const depthTag = node.depth > 24 ? `[d=${node.depth}] ` : "";
    const role = node.role || "Element";
    const labelPart = node.label ? ` "${node.label.replace(/\s+/g, " ")}"` : "";
    const attrs: string[] = [];
    if (node.resourceId) attrs.push(`id=${node.resourceId}`);
    if (node.text && node.text !== node.label) {
      attrs.push(`text="${node.text.replace(/\s+/g, " ")}"`);
    }
    if (node.clickable) attrs.push("clickable");
    if (node.scrollable) attrs.push("scrollable");
    if (node.focused) attrs.push("focused");
    if (node.checked === true) attrs.push("checked");
    if (node.enabled === false) attrs.push("disabled");
    const bounds = node.bounds
      ? `@(${Math.round(node.bounds.x)},${Math.round(node.bounds.y)} ${Math.round(node.bounds.width)}x${Math.round(node.bounds.height)})`
      : `@(${Math.round(node.x * 100)}%,${Math.round(node.y * 100)}% ${Math.round(node.width * 100)}%x${Math.round(node.height * 100)}%)`;
    const attrText = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
    lines.push(`${indent}${depthTag}${role}${labelPart}${attrText} ${bounds}`);
  }
  return lines.join("\n");
}
