import { Button, Card, Text } from "@earendil-works/elanor-react";
import { ErrorLine, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { CodingAccess } from "./coding-pane.tsx";
import type { CodingView } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

export function ProposalCard({
  coding,
  proposal,
}: {
  readonly coding: CodingAccess;
  readonly proposal: CodingView["proposal"];
}) {
  const { t } = useMessages(messages);
  const action = useAction(coding);
  if (proposal === null) return null;
  const { id, task } = proposal;
  return (
    <Card className={styles.dialog} data-choco-pi-proposal="">
      <Text className={styles.question}>{t("proposal")}</Text>
      <pre className={styles.plain}>{task}</pre>
      <div className={styles.choices}>
        <Button
          hierarchy="primary"
          onClick={() => void action.run((ctx) => coding.decide({ id, allow: true }, ctx))}
          pending={action.pending}
        >
          {t("allow")}
        </Button>
        <Button
          disabled={action.pending}
          hierarchy="secondary"
          onClick={() => void action.run((ctx) => coding.decide({ id, allow: false }, ctx))}
        >
          {t("decline")}
        </Button>
      </div>
      <ErrorLine text={action.error} />
    </Card>
  );
}
