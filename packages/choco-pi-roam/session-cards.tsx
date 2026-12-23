import { Button, Card, CopyButton, IconButton, Text } from "@earendil-works/elanor-react";
import { CloseIcon, ErrorLine, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { TerminalsPane } from "@earendil-works/pi-roam/v1/web/terminals";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import type { CodingAccess } from "./coding-pane.tsx";
import type { CodingReport, CodingView, CodingWork } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

export function GoalLine({ goal }: { readonly goal: CodingView["goal"] }) {
  const { t } = useMessages(messages);
  if (goal === null || goal.status === "complete") return null;
  return (
    <Text className={styles.note} data-choco-pi-goal={goal.status}>
      {t(goal.status === "active" ? "goalActive" : "goalPaused", goal.objective)}
    </Text>
  );
}

export function WorkList({
  coding,
  work,
}: {
  readonly coding: CodingAccess;
  readonly work: readonly CodingWork[];
}) {
  if (work.length === 0) return null;
  return (
    <ul className={styles.work}>
      {work.map((item) => (
        <WorkRow coding={coding} item={item} key={item.id} />
      ))}
    </ul>
  );
}

function WorkRow({ coding, item }: { readonly coding: CodingAccess; readonly item: CodingWork }) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  const { kind, id, label, activity } = item;
  return (
    <li className={styles.workRow} data-choco-pi-work={kind}>
      <span className={styles.toolSummary}>
        {activity === null ? label : `${label} — ${activity}`}
      </span>
      <Button
        aria-label={t("stopWork", label)}
        hierarchy="tertiary"
        onClick={() => void action.run((ctx) => coding.stopWork({ kind, id }, ctx))}
        pending={action.pending}
      >
        {t("stopRun")}
      </Button>
      <ErrorLine text={action.error} />
    </li>
  );
}

export function ReportCard({ report }: { readonly report: CodingReport | null }) {
  const { t } = useMessages(messages);
  const [closed, setClosed] = useState<string>();
  if (report === null || report.at === closed) return null;
  return (
    <Card className={styles.report} data-choco-pi-report={report.title}>
      <div className={styles.cardHead}>
        <Text className={styles.question}>{report.title}</Text>
        <IconButton
          aria-label={t("dismiss")}
          hierarchy="tertiary"
          onClick={() => {
            setClosed(report.at);
          }}
        >
          <CloseIcon aria-hidden />
        </IconButton>
      </div>
      {report.sections.map((section) => (
        <section key={section.title}>
          <Text className={styles.toolName}>{section.title}</Text>
          <dl className={styles.facts}>
            {section.rows.map(({ label, value, hint }, at) => (
              <div className={styles.fact} key={`${at}-${label}`}>
                <dt>{label}</dt>
                <dd>
                  {value}
                  {hint === null ? null : <span className={styles.hint}>{hint}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Card>
  );
}

export function HandOffCard({
  command,
  onClose,
}: {
  readonly command: string;
  readonly onClose: () => void;
}) {
  const { t } = useMessages(messages);
  const side = useSessionSide();
  return (
    <Card className={styles.dialog} data-choco-pi-handoff="">
      <Text className={styles.question}>{t("handOffText")}</Text>
      <pre className={styles.code}>{command}</pre>
      <div className={styles.choices}>
        <CopyButton value={command}>{t("copy")}</CopyButton>
        {side === undefined ? null : (
          <Button
            hierarchy="secondary"
            onClick={() => {
              side.open(TerminalsPane);
            }}
          >
            {t("openTerminals")}
          </Button>
        )}
        <Button hierarchy="tertiary" onClick={onClose}>
          {t("dismiss")}
        </Button>
      </div>
    </Card>
  );
}
