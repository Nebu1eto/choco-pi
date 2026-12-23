import { Button, Composer, Text } from "@earendil-works/elanor-react";
import { ErrorLine, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import type { CodingAccess } from "./coding-pane.tsx";
import { CommandSuggestions } from "./command-suggestions.tsx";
import type { CodingMenu, CodingView, MessageTiming } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

const MAX_ROWS = 10;

function plainText(value: readonly (string | { readonly label: string })[]): string {
  return value.map((part) => (part instanceof Object ? part.label : part)).join("");
}

export function CodingComposer({
  coding,
  view,
  commands,
}: {
  readonly coding: CodingAccess;
  readonly view: CodingView;
  readonly commands: CodingMenu["commands"];
}) {
  const { t } = useMessages(messages);
  const sending = useAction(coding);
  const stopping = useAction(coding);
  const [text, setText] = useState("");
  const running = view.status.kind === "running";
  const failed = view.status.kind === "failed" || view.status.kind === "refused";
  const putBack = (parts: readonly string[]): void => {
    setText((now) => [...parts, now].filter((part) => part !== "").join("\n\n"));
  };
  const send = async (timing: MessageTiming): Promise<void> => {
    if (text.trim() === "") return;
    setText("");
    const result = await sending.overlap((ctx) => coding.send({ text, timing }, ctx));
    if (result.kind === "failed") putBack([text]);
  };
  const interrupt = async (): Promise<void> => {
    const result = await stopping.run((ctx) => coding.interrupt({}, ctx));
    if (result.kind !== "done") return;
    const { steering, followUp } = result.value;
    putBack([...steering, ...followUp]);
  };
  return (
    <Composer.Root
      onSubmit={() => void send(running ? "steer" : "now")}
      onValueChange={(value) => {
        setText(plainText(value));
      }}
      toText={plainText}
      value={text === "" ? [] : [text]}
    >
      <Queued label={t("queuedNow")} texts={view.queue.steering} />
      <Queued label={t("queuedAfter")} texts={view.queue.followUp} />
      <Unsent coding={coding} onPutBack={putBack} texts={view.unsent} />
      <ErrorLine text={failed ? undefined : (sending.error ?? stopping.error)} />
      <CommandSuggestions commands={commands} />
      <Composer.Panel>
        <Composer.InputGroup>
          <Composer.Prompt
            aria-label={t("placeholder")}
            data-choco-pi-prompt=""
            maxRows={MAX_ROWS}
            placeholder={t("placeholder")}
          />
          <Composer.Controls className={styles.controls}>
            {running ? (
              <>
                <Button
                  disabled={text.trim() === ""}
                  hierarchy="tertiary"
                  onClick={() => void send("after")}
                >
                  {t("after")}
                </Button>
                <Composer.Stop
                  aria-label={t("stopRun")}
                  key="stop"
                  onClick={() => void interrupt()}
                />
              </>
            ) : null}
            <Composer.Submit aria-label={running ? t("steer") : t("send")} key="send" />
          </Composer.Controls>
        </Composer.InputGroup>
      </Composer.Panel>
    </Composer.Root>
  );
}

function Queued({ label, texts }: { readonly label: string; readonly texts: readonly string[] }) {
  if (texts.length === 0) return null;
  return (
    <Text className={styles.note} data-choco-pi-queued="">
      {label}: {texts.join(" · ")}
    </Text>
  );
}

function Unsent({
  coding,
  texts,
  onPutBack,
}: {
  readonly coding: CodingAccess;
  readonly texts: readonly string[];
  readonly onPutBack: (texts: readonly string[]) => void;
}) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  if (texts.length === 0) return null;
  const take = async (): Promise<void> => {
    const result = await action.run((ctx) => coding.takeUnsent({}, ctx));
    if (result.kind === "done") onPutBack(result.value);
  };
  return (
    <div className={styles.workRow} data-choco-pi-unsent="">
      <Queued label={t("unsent")} texts={texts} />
      <Button hierarchy="tertiary" onClick={() => void take()} pending={action.pending}>
        {t("putBack")}
      </Button>
      <ErrorLine text={action.error} />
    </div>
  );
}
