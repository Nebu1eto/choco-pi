import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import {
  CodeIcon,
  ErrorLine,
  useAction,
  useHeld,
  useLinks,
  useMe,
  useMessages,
  usePageSlot,
  useSheet,
} from "@earendil-works/pi-roam/v1/web";
import { FolderPicker } from "@earendil-works/pi-roam/v1/web/files";
import {
  type ComposerButtonProps,
  useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect } from "react";
import { Coding, CodingStarts } from "./contract.ts";
import { CodingPane, JUST_MADE, JustMade } from "./contract.web.ts";
import { messages } from "./messages.ts";

export function StartSession({ where }: ComposerButtonProps) {
  const me = useMe();
  if (me?.kind !== "person" || !me.owner) return null;
  if (where.session === undefined) return <Starter place={where.workspace} />;
  return <PaneOpener session={where.session} />;
}

function Starter({ place }: { readonly place: ComposerButtonProps["where"]["workspace"] }) {
  const { t } = useMessages(messages);
  const sheet = useSheet();
  const links = useLinks();
  const [, setMade] = usePageSlot(JustMade, JUST_MADE);
  const hold = useHeld(CodingStarts, {}, ["device"]);
  const starts = hold.kind === "ready" ? hold.held.plain : undefined;
  const device = hold.kind === "ready" ? hold.held.data.device : null;
  const action = useAction(starts);
  const make = async (folder: string): Promise<void> => {
    sheet.close();
    if (starts === undefined) return;
    const result = await action.run((ctx) => starts.make({ place, folder }, ctx));
    if (result.kind !== "done") return;
    setMade(result.value.session);
    links.open({ kind: "workspace", workspace: result.value.session });
  };
  return (
    <>
      <Button
        data-choco-pi-start=""
        disabled={device === null}
        hierarchy="secondary"
        iconStart={<CodeIcon />}
        onClick={() => {
          sheet.open("folder");
        }}
        pending={action.pending}
      >
        {t("startHere")}
      </Button>
      <ErrorLine text={action.error} />
      {sheet.isOpen("folder") && device !== null ? (
        <FolderPicker
          machine={device}
          onClose={() => {
            sheet.close();
          }}
          onPick={(folder) => void make(folder)}
          workspace={place}
        />
      ) : null}
    </>
  );
}

function PaneOpener({ session }: { readonly session: SessionId }) {
  const { t } = useMessages(messages);
  const side = useSessionSide();
  const [made, setMade] = usePageSlot(JustMade, JUST_MADE);
  const hold = useHeld(Coding, { session }, ["view"]);
  useEffect(() => {
    if (side === undefined || made !== session) return;
    setMade("");
    side.open(CodingPane);
  }, [side, made, session, setMade]);
  if (side === undefined || hold.kind !== "ready") return null;
  const { folder, proposal } = hold.held.data.view;
  if (folder === null && proposal === null) return null;
  return (
    <Button
      data-choco-pi-open=""
      hierarchy={proposal === null ? "tertiary" : "primary"}
      iconStart={<CodeIcon />}
      onClick={() => {
        side.open(CodingPane);
      }}
    >
      {proposal === null ? t("title") : t("question")}
    </Button>
  );
}
