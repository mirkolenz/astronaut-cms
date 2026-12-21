import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { MessageCircleQuestion } from "lucide-react";
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoices,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@/client/components/ui/questionnaire";
import { ToolTrace } from "@/client/components/ai/tool-call";
import {
  ASK_TOOL,
  answersSchema,
  questionsSchema,
  type Answers,
  type Question,
} from "@/client/lib/ai/ask";
import { chat } from "@/client/lib/ai/chat";
import { toolInput, type CmsToolUIPart } from "@/client/lib/ai/messages";

// The form field of a question, which holds its chosen and written answers.
const fieldName = (index: number) => `question-${index}`;

/** Asks the questions one at a time, with their options, another answer, and skipping optional ones. */
function QuestionsForm({
  questions,
  onAnswer,
}: {
  questions: Question[];
  onAnswer: (answers: Answers) => void;
}) {
  const { t } = useTranslation();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const data = new FormData(event.currentTarget);

    onAnswer(
      questions.map(({ question }, index) => ({
        question,
        answers: data
          .getAll(fieldName(index))
          .flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : [])),
      })),
    );
  };

  return (
    <Questionnaire
      items={questions.map(({ options = [], optional = false }, index) => ({
        name: fieldName(index),
        required: !optional,
        choices: options.map((value) => ({ value })),
      }))}
      onSubmit={submit}
      className="rounded-3xl border p-4"
    >
      {questions.length > 1 && (
        <QuestionnaireProgress
          aria-label={t(($) => $.ai.ask.progressLabel)}
          render={(props, { current, total }) => (
            <div {...props}>{t(($) => $.ai.ask.progress, { current, total })}</div>
          )}
        />
      )}
      {questions.map(({ question, options = [], multiple = false, optional = false }, index) => (
        <QuestionnaireItem
          key={index}
          name={fieldName(index)}
          required={!optional}
          multiple={multiple}
        >
          <QuestionnaireTitle>{question}</QuestionnaireTitle>
          <QuestionnaireChoices>
            {options.map((option) => (
              <QuestionnaireChoice key={option} value={option}>
                {option}
              </QuestionnaireChoice>
            ))}
            <QuestionnaireInput
              aria-label={t(($) => $.ai.ask.other)}
              placeholder={t(($) => (options.length === 0 ? $.ai.ask.answer : $.ai.ask.other))}
            />
          </QuestionnaireChoices>
          <QuestionnaireError>
            {t(($) => (optional ? $.ai.ask.answerOrSkip : $.ai.ask.answerRequired))}
          </QuestionnaireError>
        </QuestionnaireItem>
      ))}
      <QuestionnaireActions>
        <QuestionnairePrevious>{t(($) => $.ai.ask.previous)}</QuestionnairePrevious>
        <QuestionnaireSkip>{t(($) => $.ai.ask.skip)}</QuestionnaireSkip>
        <QuestionnaireNext>{t(($) => $.ai.ask.next)}</QuestionnaireNext>
        <QuestionnaireSubmit>{t(($) => $.ai.ask.submit)}</QuestionnaireSubmit>
      </QuestionnaireActions>
    </Questionnaire>
  );
}

/**
 * Questions of the model, asked in a form while the reply waits for them, `active` only for the last message.
 * Afterwards they show with their answers. Nothing shows while the questions stream.
 */
export function AskCall({ part, active }: { part: CmsToolUIPart; active: boolean }) {
  const { t } = useTranslation();
  const questions = toolInput(part, ASK_TOOL, questionsSchema)?.questions;

  if (!questions) return null;

  if (active && part.state === "input-available") {
    return (
      <QuestionsForm
        questions={questions}
        onAnswer={(output) =>
          void chat.addToolOutput({ tool: ASK_TOOL, toolCallId: part.toolCallId, output })
        }
      />
    );
  }

  const answers =
    part.state === "output-available" ? answersSchema.safeParse(part.output).data : undefined;

  return (
    <ToolTrace
      icon={<MessageCircleQuestion />}
      title={t(($) => $.ai.ask.title, { count: questions.length })}
      description={t(($) => (answers ? $.ai.ask.answered : $.ai.ask.unanswered))}
      status={part.state === "output-error" ? "error" : undefined}
    >
      <dl className="flex flex-col gap-2 text-sm">
        {questions.map(({ question }, index) => (
          <div key={index}>
            <dt className="font-medium text-foreground">{question}</dt>
            <dd>{answers?.[index]?.answers.join(", ") || t(($) => $.ai.ask.noAnswer)}</dd>
          </div>
        ))}
      </dl>
    </ToolTrace>
  );
}
