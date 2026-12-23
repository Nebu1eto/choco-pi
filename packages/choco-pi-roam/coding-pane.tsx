import { Button, EmptyState, Notice, Text } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import {
  CodeIcon,
  ErrorLine,
  type PlainAccess,
  useAction,
  useHeld,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { CodingComposer } from "./coding-composer.tsx";
import type { CodingView, TranscriptRow } from "./coding-view.ts";
import { Coding } from "./contract.ts";
import { DialogCard } from "./dialog-card.tsx";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";
import { TranscriptRows } from "./transcript-rows.tsx";

export type CodingAccess = PlainAccess<typeof Coding>;

export function CodingPaneView({ session }: SidePartProps<undefined>) {
  return <HeldPane key={session} session={session} />;
}

function HeldPane({ session }: { readonly session: SessionId }) {
  const { t } = useMessages(messages);
  const hold = useHeld(Coding, { session }, ["view", "rows"]);
  if (hold.kind === "loading") return <Text className={styles.faded}>{t("loading")}</Text>;
  if (hold.kind === "unavailable")
    return (
      <Text className={styles.faded} role="alert">
        {t("ownersOnly")}
      </Text>
    );
  if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
  const { data, plain } = hold.held;
  if (data.view.folder === null) return <Unstarted coding={plain} status={data.view.status} />;
  return <Pane coding={plain} more={data.rows.moreAfter} rows={data.rows.rows} view={data.view} />;
}

function Unstarted({
  coding,
  status,
}: {
  readonly coding: CodingAccess;
  readonly status: CodingView["status"];
}) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  return (
    <div className={styles.empty} data-choco-pi-unstarted="">
      <EmptyState.Root>
        <EmptyState.Illustration>
          <CodeIcon aria-hidden />
        </EmptyState.Illustration>
        <EmptyState.Body>
          <EmptyState.Copy>
            <EmptyState.Title level={3}>{t("emptyTitle")}</EmptyState.Title>
            <EmptyState.Description>{t("emptyText")}</EmptyState.Description>
          </EmptyState.Copy>
          <EmptyState.Actions>
            <Button
              hierarchy="primary"
              onClick={() => void action.run((ctx) => coding.start({}, ctx))}
              pending={action.pending || status.kind === "starting"}
            >
              {t("start")}
            </Button>
          </EmptyState.Actions>
        </EmptyState.Body>
      </EmptyState.Root>
      <ErrorLine text={action.error} />
    </div>
  );
}

function Pane({
  coding,
  view,
  rows,
  more,
}: {
  readonly coding: CodingAccess;
  readonly view: CodingView;
  readonly rows: readonly TranscriptRow[];
  readonly more: boolean;
}) {
  return (
    <section className={styles.pane} data-choco-pi-pane={view.status.kind}>
      <StatusLine view={view} />
      <TranscriptRows coding={coding} more={more} newestFirst={rows} />
      <div className={styles.dock}>
        <Problems coding={coding} view={view} />
        <Notices notices={view.notices} />
        {view.dialogs.map((dialog) => (
          <DialogCard coding={coding} dialog={dialog} key={dialog.id} />
        ))}
        <CodingComposer coding={coding} view={view} />
      </div>
    </section>
  );
}

function StatusLine({ view }: { readonly view: CodingView }) {
  const { t } = useMessages(messages);
  const { status, background, model, compacting } = view;
  const label = compacting
    ? t("statusCompacting")
    : {
        stopped: t("statusStopped"),
        starting: t("statusStarting"),
        ready: t("statusReady"),
        running: t("statusRunning"),
        stopping: t("statusStopping"),
        refused: "",
        failed: "",
      }[status.kind];
  const parts = [label, background === 0 ? "" : t("background", background), model ?? ""];
  return (
    <div className={styles.status} data-choco-pi-status="" role="status">
      {parts.filter((part) => part !== "").join(" · ")}
    </div>
  );
}

function Problems({ coding, view }: { readonly coding: CodingAccess; readonly view: CodingView }) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  const { status } = view;
  const stopped = status.kind === "refused" || status.kind === "failed" ? status.why : undefined;
  const signedOut = status.kind === "ready" && view.model === null;
  return (
    <>
      {view.interrupted ? <Text className={styles.faded}>{t("interrupted")}</Text> : null}
      {stopped === undefined ? null : (
        <Notice.Root semantic="negative">
          <Notice.Icon />
          <Notice.Title>{stopped}</Notice.Title>
          <Notice.Actions>
            <Notice.Action onClick={() => void action.run((ctx) => coding.start({}, ctx))}>
              {t("tryAgain")}
            </Notice.Action>
          </Notice.Actions>
        </Notice.Root>
      )}
      {signedOut ? (
        <Notice.Root defaultOpen semantic="warning">
          <Notice.Icon />
          <Notice.Title>{t("signedOutTitle")}</Notice.Title>
          <Notice.Actions>
            <Notice.Action onClick={() => void action.run((ctx) => coding.restart({}, ctx))}>
              {t("restart")}
            </Notice.Action>
          </Notice.Actions>
          <Notice.Detail>{t("signedOutText")}</Notice.Detail>
        </Notice.Root>
      ) : null}
    </>
  );
}

const SEMANTICS = { info: "information", warning: "warning", error: "negative" } as const;

function Notices({ notices }: { readonly notices: CodingView["notices"] }) {
  const [closed, setClosed] = useState<ReadonlySet<number>>(new Set());
  const newest = notices.findLast(({ id }) => !closed.has(id));
  if (newest === undefined) return null;
  return (
    <Notice.Root
      data-choco-pi-notice={newest.level}
      key={newest.id}
      onClose={() => {
        setClosed((before) => new Set([...before, newest.id]));
      }}
      semantic={SEMANTICS[newest.level]}
    >
      <Notice.Icon />
      <Notice.Title>{newest.text}</Notice.Title>
      <Notice.Close />
    </Notice.Root>
  );
}
