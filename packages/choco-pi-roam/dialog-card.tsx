import { Button, Card, Text, TextArea } from "@earendil-works/elanor-react";
import { ErrorLine, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import type { CodingAccess } from "./coding-pane.tsx";
import type { CodingDialog, DialogAnswer } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

export function DialogCard({
  coding,
  dialog,
}: {
  readonly coding: CodingAccess;
  readonly dialog: CodingDialog;
}) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  const answer = (given: DialogAnswer): void => {
    void action.run((ctx) => coding.answer({ dialog: dialog.id, answer: given }, ctx));
  };
  return (
    <Card
      aria-label={t("question")}
      className={styles.dialog}
      data-choco-pi-dialog={dialog.kind}
      role="group"
    >
      <Text className={styles.question}>{dialog.title}</Text>
      <Choices answer={answer} dialog={dialog} pending={action.pending} />
      <ErrorLine text={action.error} />
    </Card>
  );
}

type ChoicesProps = {
  readonly dialog: CodingDialog;
  readonly pending: boolean;
  readonly answer: (given: DialogAnswer) => void;
};

function Choices({ dialog, pending, answer }: ChoicesProps) {
  const { t } = useMessages(messages);
  const cancel = (
    <Button
      disabled={pending}
      hierarchy="tertiary"
      onClick={() => {
        answer({ kind: "cancelled" });
      }}
    >
      {t("cancel")}
    </Button>
  );
  if (dialog.kind === "confirm")
    return (
      <>
        <pre className={styles.plain}>{dialog.message}</pre>
        <div className={styles.choices}>
          <Button
            disabled={pending}
            hierarchy="primary"
            onClick={() => {
              answer({ kind: "confirmed", confirmed: true });
            }}
          >
            {t("yes")}
          </Button>
          <Button
            disabled={pending}
            hierarchy="secondary"
            onClick={() => {
              answer({ kind: "confirmed", confirmed: false });
            }}
          >
            {t("no")}
          </Button>
        </div>
      </>
    );
  if (dialog.kind === "select")
    return (
      <div className={styles.options}>
        {dialog.options.map((option) => (
          <Button
            disabled={pending}
            hierarchy="secondary"
            key={option}
            onClick={() => {
              answer({ kind: "value", value: option });
            }}
          >
            {option}
          </Button>
        ))}
        {cancel}
      </div>
    );
  return (
    <Written
      answer={answer}
      cancel={cancel}
      pending={pending}
      placeholder={dialog.kind === "input" ? dialog.placeholder : ""}
      start={dialog.kind === "editor" ? dialog.prefill : ""}
    />
  );
}

function Written({
  start,
  placeholder,
  pending,
  cancel,
  answer,
}: {
  readonly start: string;
  readonly placeholder: string;
  readonly pending: boolean;
  readonly cancel: React.ReactNode;
  readonly answer: ChoicesProps["answer"];
}) {
  const { t } = useMessages(messages);
  const [value, setValue] = useState(start);
  return (
    <>
      <TextArea
        aria-label={t("answer")}
        onChange={(event) => {
          setValue(event.currentTarget.value);
        }}
        placeholder={placeholder}
        value={value}
      />
      <div className={styles.choices}>
        <Button
          disabled={pending}
          hierarchy="primary"
          onClick={() => {
            answer({ kind: "value", value });
          }}
        >
          {t("answer")}
        </Button>
        {cancel}
      </div>
    </>
  );
}
