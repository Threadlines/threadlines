import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ciRefsQueryOptions } from "../../lib/ciReactQuery";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxStatus,
  ComboboxTrigger,
} from "../ui/combobox";
import { SelectButton } from "../ui/select";
import type { CiSource } from "./ci.logic";
import { ciRefChoices } from "./ciRefs.logic";

const SEARCH_DEBOUNCE_MS = 250;

/** Picks the branch or tag a workflow runs on, from the ones the repository has. */
export function CiRefPicker({
  source,
  defaultBranch,
  value,
  onChange,
}: {
  readonly source: CiSource;
  readonly defaultBranch: string;
  readonly value: string;
  readonly onChange: (ref: string) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const typed = query.trim();
  const [searched] = useDebouncedValue(typed, { wait: SEARCH_DEBOUNCE_MS });

  // Read with the form, so the list is there by the time it opens.
  const first = useQuery(ciRefsQueryOptions(source, ""));
  // A list that has everything is searched right here.
  const needsSearch = typed !== "" && first.data?.hasMore === true;
  const search = useQuery({
    ...ciRefsQueryOptions(source, searched),
    enabled: needsSearch && searched === typed,
  });
  const found = needsSearch && searched === typed ? search : null;
  const failed = first.isError || found?.isError === true;

  const { branches, tags } = ciRefChoices({
    defaultBranch,
    typed,
    // Until the host answers, what the first list has of it.
    list: found?.data ?? first.data,
  });
  // Only when the list may lack it: GitHub refuses a name it doesn't have.
  const typedOnly = failed && typed !== "" && ![...branches, ...tags].includes(typed);
  const names = [...branches, ...tags, ...(typedOnly ? [typed] : [])];

  const status = failed
    ? first.data === undefined
      ? "Couldn't load branches and tags. Type a name to use it."
      : "Couldn't search every branch and tag. Type a name to use it."
    : first.isPending
      ? "Loading branches and tags…"
      : needsSearch && found?.data === undefined
        ? "Searching…"
        : typed === "" && first.data?.hasMore === true
          ? "Type to search every branch and tag."
          : found?.data?.hasMore === true
            ? "More names match. Keep typing."
            : null;

  const item = (name: string, label = name) => (
    <ComboboxItem
      key={name}
      index={names.indexOf(name)}
      value={name}
      contentClassName="flex min-w-0 items-baseline gap-2"
    >
      <span className="min-w-0 flex-1 wrap-anywhere">{label}</span>
      {name === defaultBranch ? (
        <span className="shrink-0 text-xs text-muted-foreground">default</span>
      ) : null}
    </ComboboxItem>
  );
  return (
    <Combobox
      items={names}
      filteredItems={names}
      value={value}
      autoHighlight
      onOpenChange={(open) => {
        if (open) void queryClient.prefetchQuery(ciRefsQueryOptions(source, ""));
        else setQuery("");
      }}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <ComboboxTrigger render={<SelectButton data-testid="ci-start-ref" />}>
        {value}
      </ComboboxTrigger>
      <ComboboxPopup className="w-80">
        <div className="border-b p-1">
          <ComboboxInput
            className="rounded-md [&_input]:font-sans"
            inputClassName="ring-0"
            placeholder="Search branches and tags"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            showTrigger={false}
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <ComboboxEmpty>{status === null ? "No branch or tag matches." : null}</ComboboxEmpty>
        <ComboboxList className="max-h-72">
          {branches.length > 0 ? (
            <ComboboxGroup>
              <ComboboxGroupLabel>Branches</ComboboxGroupLabel>
              {branches.map((name) => item(name))}
            </ComboboxGroup>
          ) : null}
          {tags.length > 0 ? (
            <ComboboxGroup>
              <ComboboxGroupLabel>Tags</ComboboxGroupLabel>
              {tags.map((name) => item(name))}
            </ComboboxGroup>
          ) : null}
          {typedOnly ? item(typed, `Use "${typed}"`) : null}
        </ComboboxList>
        <ComboboxStatus className="font-normal not-empty:border-t">{status}</ComboboxStatus>
      </ComboboxPopup>
    </Combobox>
  );
}
