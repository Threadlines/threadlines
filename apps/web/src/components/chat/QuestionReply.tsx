/**
 * The user's answer to an agent's questions, inside their bubble: each
 * question, small, over what they picked or typed. Folded, a question takes
 * three lines at most; open, it shows whole, with every choice it offered.
 */
import { CheckIcon, MinusIcon, PencilLineIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import type { ScopedThreadRef } from "@threadlines/contracts";

import type { InlineSkill } from "../../lib/inlineMarkdownTokens";
import { cn } from "../../lib/utils";
import {
  askingSentence,
  foldedQuestion,
  questionAnswerText,
  type QuestionReply,
  type QuestionReplyItem,
} from "../../questionReply";
import { SkillInlineText } from "./SkillInlineText";

interface TextProps {
  readonly skills: ReadonlyArray<InlineSkill>;
  readonly threadRef: ScopedThreadRef | null;
  readonly searchHighlightQuery: string | undefined;
}

export const QuestionReplyItems = memo(function QuestionReplyItems({
  reply,
  opened,
  transcriptMessageId,
  ...text
}: TextProps & {
  readonly reply: QuestionReply;
  readonly opened: boolean;
  /** The message, for quoting a selection of this; undefined when it isn't its words. */
  readonly transcriptMessageId: string | undefined;
}) {
  return (
    <div
      className="space-y-3"
      data-question-reply=""
      data-transcript-message-body={transcriptMessageId === undefined ? undefined : "true"}
      data-transcript-message-id={transcriptMessageId}
      data-transcript-message-role={transcriptMessageId === undefined ? undefined : "user"}
      data-chat-find-body=""
      // All of it is counted (chatFindRows): a match past the fold opens it.
      data-chat-find-folded={opened ? undefined : ""}
    >
      {reply.items.map((item) => (
        <div key={item.id} data-question-reply-item={item.answer}>
          <p
            className={cn(
              "text-xs leading-[18px] whitespace-pre-wrap wrap-anywhere text-muted-foreground",
              !opened && "line-clamp-3",
            )}
          >
            <SkillInlineText
              text={opened ? item.question : foldedQuestion(item.question)}
              {...text}
            />
          </p>
          <QuestionAnswer item={item} opened={opened} text={text} />
        </div>
      ))}
    </div>
  );
});

function QuestionAnswer({
  item,
  opened,
  text,
}: {
  readonly item: QuestionReplyItem;
  readonly opened: boolean;
  readonly text: TextProps;
}) {
  const shown = item.choices.flatMap((choice, index) =>
    opened || choice.picked ? [{ choice, index }] : [],
  );
  if (shown.length === 0 && item.answer === "chat") return null;
  return (
    <div className="mt-1 space-y-1">
      {shown.map(({ choice, index }) => (
        <AnswerLine key={index} glyph={choice.picked ? <AnswerGlyph answer="picked" /> : null}>
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className={choice.picked ? "text-foreground" : "text-muted-foreground"}>
              {opened ? (
                <span className="sr-only">{choice.picked ? "Picked: " : "Not picked: "}</span>
              ) : null}
              <SkillInlineText text={choice.label} {...text} />
            </span>
            {opened && choice.recommended ? (
              <span className="text-xs text-muted-foreground" data-chat-find-ignore="">
                Recommended
              </span>
            ) : null}
          </p>
          {opened && choice.description !== null ? (
            <p className="text-xs leading-[18px] text-muted-foreground">
              <SkillInlineText text={choice.description} {...text} />
            </p>
          ) : null}
        </AnswerLine>
      ))}
      {item.answer === "typed" ? (
        <AnswerLine glyph={<AnswerGlyph answer="typed" />}>
          <p className="whitespace-pre-wrap text-foreground">
            <SkillInlineText text={item.typed ?? ""} {...text} />
          </p>
        </AnswerLine>
      ) : item.answer === "skipped" || item.answer === "closed" ? (
        <AnswerLine glyph={<AnswerGlyph answer={item.answer} />}>
          <p className="text-muted-foreground" data-chat-find-ignore="">
            {questionAnswerText(item)}
          </p>
        </AnswerLine>
      ) : null}
    </div>
  );
}

/**
 * The reply on one line, for a list: every answer first, then what was asked,
 * so a narrow screen cuts the question and not the answer.
 */
export function QuestionReplyLine({ reply }: { readonly reply: QuestionReply }) {
  return (
    <>
      {reply.items.map((item) =>
        item.answer === "chat" ? null : (
          <span
            key={item.id}
            className="me-1 text-foreground"
            data-question-reply-item={item.answer}
          >
            <AnswerGlyph answer={item.answer} className="me-1 inline size-3 align-[-2px]" />
            {item.answer === "picked"
              ? item.choices.flatMap(({ label, picked }) => (picked ? [label] : [])).join(", ")
              : questionAnswerText(item)}{" "}
          </span>
        ),
      )}
      {reply.chatReply !== null ? (
        <span className="me-1 text-foreground">{reply.chatReply} </span>
      ) : null}
      <span className="text-muted-foreground">
        {reply.items.map((item) => askingSentence(item.question)).join(" ")}
      </span>
    </>
  );
}

function AnswerGlyph({
  answer,
  className = "size-3.5",
}: {
  readonly answer: Exclude<QuestionReplyItem["answer"], "chat">;
  readonly className?: string;
}) {
  const Glyph = answer === "picked" ? CheckIcon : answer === "typed" ? PencilLineIcon : MinusIcon;
  return (
    <Glyph
      aria-hidden
      className={cn(
        className,
        answer === "picked" ? "text-primary-readable" : "text-muted-foreground",
      )}
    />
  );
}

/** One line of an answer, its glyph on the first line of the text. */
function AnswerLine({
  glyph,
  children,
}: {
  readonly glyph: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex gap-2 text-sm leading-relaxed">
      <span className="flex h-lh w-3.5 shrink-0 items-center">{glyph}</span>
      <div className="min-w-0 wrap-anywhere">{children}</div>
    </div>
  );
}
