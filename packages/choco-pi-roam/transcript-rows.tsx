import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Button, Collapsible, Message, Notice, Text } from "@earendil-works/elanor-react";
import { useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { memo } from "react";
import type { CodingAccess } from "./coding-pane.tsx";
import type { ToolCall, TranscriptRow } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

export function TranscriptRows({
  coding,
  newestFirst,
  more,
}: {
  readonly coding: CodingAccess;
  readonly newestFirst: readonly TranscriptRow[];
  readonly more: boolean;
}) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  return (
    <div className={styles.scroll}>
      <div className={styles.rows} data-choco-pi-rows="" data-selectable="">
        {more ? (
          <Button
            hierarchy="tertiary"
            onClick={() => void action.run((ctx) => coding.more({}, ctx))}
            pending={action.pending}
          >
            {t("earlier")}
          </Button>
        ) : null}
        {newestFirst.toReversed().map((row) => (
          <Row key={row.at} row={row} />
        ))}
      </div>
    </div>
  );
}

const Row = memo(function Row({ row }: { readonly row: TranscriptRow }) {
  const { t } = useMessages(messages);
  if (row.tool !== null) return <ToolRow tool={row.tool} />;
  if (row.kind === "user")
    return (
      <Message.Root align="end" aria-label={t("you")} data-choco-pi-row="user">
        <Message.Bubble>
          <Message.Text>{row.text}</Message.Text>
        </Message.Bubble>
      </Message.Root>
    );
  if (row.kind === "answer")
    return (
      <div className={styles.answer} data-choco-pi-row="answer">
        <Markdown breaks text={row.text} writing={row.live} />
      </div>
    );
  if (row.kind === "thinking") return <Folded label={t("thinking")} text={row.text} />;
  if (row.kind === "problem")
    return (
      <Notice.Root data-choco-pi-row="problem" live={false} semantic="negative">
        <Notice.Icon />
        <Notice.Title>{row.text}</Notice.Title>
      </Notice.Root>
    );
  return (
    <Text className={styles.note} data-choco-pi-row="note">
      {row.text}
    </Text>
  );
});

function Folded({ label, text }: { readonly label: string; readonly text: string }) {
  return (
    <Collapsible.Root data-choco-pi-row="thinking">
      <Collapsible.Trigger className={styles.trigger}>{label}</Collapsible.Trigger>
      <Collapsible.Panel>
        <pre className={styles.plain}>{text}</pre>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function ToolRow({ tool }: { readonly tool: ToolCall }) {
  const { t } = useMessages(messages);
  const state = { running: t("toolRunning"), done: t("toolDone"), failed: t("toolFailed") }[
    tool.state
  ];
  return (
    <Collapsible.Root data-choco-pi-row="tool" data-state-of-tool={tool.state}>
      <Collapsible.Trigger className={styles.trigger}>
        <span className={styles.toolName}>{tool.name}</span>
        <span className={styles.toolSummary}>{tool.summary}</span>
        <span className={styles.toolState} data-state={tool.state}>
          {state}
        </span>
      </Collapsible.Trigger>
      <Collapsible.Panel className={styles.toolBody}>
        {tool.input === "" ? null : (
          <>
            <Text className={styles.note}>{t("input")}</Text>
            <pre className={styles.code}>{tool.input}</pre>
          </>
        )}
        <Text className={styles.note}>{t("output")}</Text>
        <pre className={styles.code}>{tool.output === "" ? t("noOutput") : tool.output}</pre>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
