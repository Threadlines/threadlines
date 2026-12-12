import type {
  ChatSkillReference,
  ProviderExtensionPlugin,
  ServerProviderSkill,
} from "@threadlines/contracts";

import { isPluginMentionId } from "./composerMentionPath";
import { forEachMentionMatch, splitPromptIntoComposerSegments } from "./composer-editor-mentions";

export function resolveComposerSkillReferences(
  prompt: string,
  skills: ReadonlyArray<ServerProviderSkill>,
): ChatSkillReference[] {
  const enabledSkillByName = new Map<string, ServerProviderSkill>();
  for (const skill of skills) {
    if (skill.enabled && !enabledSkillByName.has(skill.name)) {
      enabledSkillByName.set(skill.name, skill);
    }
  }

  const references: ChatSkillReference[] = [];
  const seen = new Set<string>();
  for (const segment of splitPromptIntoComposerSegments(prompt)) {
    if (segment.type !== "skill") continue;
    const skill = enabledSkillByName.get(segment.name);
    if (!skill) continue;
    const key = `${skill.name}\u0000${skill.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push({ name: skill.name, path: skill.path });
  }
  return references;
}

// Codex accepts linked mentions in both new turns and follow-ups. Keep the
// ID in the text so edits and retries cannot retain a deleted reference.
export function resolveComposerReferences(
  prompt: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  plugins: ReadonlyArray<ProviderExtensionPlugin> | undefined,
) {
  const references = resolveComposerSkillReferences(prompt, skills);
  if (!prompt.includes("plugin://")) return { text: prompt, references };
  let text = "";
  let cursor = 0;
  forEachMentionMatch(prompt + " ", (match, offset) => {
    const path = match.value;
    if (!path.startsWith("plugin://")) return;
    const id = path.slice("plugin://".length);
    const plugin = plugins?.find(
      (candidate) => candidate.id === id && candidate.enabled && candidate.installed,
    );
    const label = "@" + (plugin?.name ?? id.split("@")[0]);
    text += prompt.slice(cursor, offset + match.start);
    const preserveId = plugins === undefined && isPluginMentionId(id);
    text += plugin || preserveId ? "[" + label + "](" + path + ")" : label;
    cursor = offset + match.end;
  });
  return { text: text + prompt.slice(cursor), references };
}
