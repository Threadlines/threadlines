const SIMPLE_MENTION_PATH_REGEX = /^[^\s@"\\]+$/u;

export function serializeComposerMentionPath(path: string): string {
  if (SIMPLE_MENTION_PATH_REGEX.test(path)) {
    return path;
  }
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

const CODEX_PLUGIN_LINK = /\[(@[\w.-]+)\]\((plugin:\/\/[\w.@~-]+)\)/gu;

export function visiblePluginMentions(text: string): string {
  return text.replace(CODEX_PLUGIN_LINK, "$1");
}

export function restorePluginMentions(text: string): string {
  const draft = text.replace(
    CODEX_PLUGIN_LINK,
    (_, _label, path: string) => "@" + serializeComposerMentionPath(path),
  );
  // The editor recognizes a mention once whitespace follows it.
  return /(?:^|\s)@(?:"plugin:\/\/[\w.@~-]+"|plugin:\/\/[\w.~-]+)$/u.test(draft)
    ? draft + " "
    : draft;
}

// A saved chip may be sent before the workspace plugin list has loaded.
export function isPluginMentionId(id: string): boolean {
  return /^[\w.-]+(?:@[\w.@~-]+)?$/u.test(id);
}
