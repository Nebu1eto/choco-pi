import { Button, IconButton } from "@earendil-works/elanor-react";
import {
  CheckIcon,
  Menu,
  MoreHorizIcon,
  useMessages,
  usePopup,
} from "@earendil-works/pi-roam/v1/web";
import type { ReactElement, ReactNode } from "react";
import type { CodingMenu, CodingView } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

export type SessionActions = {
  readonly setModel: (provider: string, id: string) => void;
  readonly setEffort: (level: string) => void;
  readonly run: (command: string) => void;
  readonly startNew: () => void;
  readonly restart: () => void;
  readonly handOff: () => void;
};

function PopupMenu({
  trigger,
  label,
  children,
}: {
  readonly trigger: ReactElement;
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  const popup = usePopup();
  return (
    <Menu.Root popup={popup}>
      <Menu.Trigger render={trigger}>{label}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4}>
          <Menu.Popup className={styles.menu}>{children}</Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function Choice({
  chosen,
  children,
  onPick,
}: {
  readonly chosen: boolean;
  readonly children: ReactNode;
  readonly onPick: () => void;
}) {
  return (
    <Menu.Item aria-current={chosen} onClick={onPick}>
      <span className={styles.choiceMark}>{chosen ? <CheckIcon aria-hidden /> : null}</span>
      {children}
    </Menu.Item>
  );
}

export function SessionControls({
  view,
  menu,
  actions,
}: {
  readonly view: CodingView;
  readonly menu: CodingMenu;
  readonly actions: SessionActions;
}) {
  const { t } = useMessages(messages);
  const { model, effort, context } = view;
  const providers = [...new Set(menu.models.map(({ provider }) => provider))];
  const used =
    context === null || context.window === 0 ? undefined : context.tokens / context.window;
  return (
    <div className={styles.footer}>
      {menu.models.length === 0 ? null : (
        <PopupMenu
          label={model?.name ?? t("chooseModel")}
          trigger={<Button data-choco-pi-model="" hierarchy="tertiary" />}
        >
          {providers.map((provider) => (
            <Menu.Group key={provider}>
              <Menu.GroupLabel>{provider}</Menu.GroupLabel>
              {menu.models
                .filter((choice) => choice.provider === provider)
                .map(({ id, name }) => (
                  <Choice
                    chosen={model?.provider === provider && model.id === id}
                    key={id}
                    onPick={() => {
                      actions.setModel(provider, id);
                    }}
                  >
                    {name}
                  </Choice>
                ))}
            </Menu.Group>
          ))}
        </PopupMenu>
      )}
      {menu.efforts.length < 2 ? null : (
        <PopupMenu
          label={t("effort", effort)}
          trigger={<Button data-choco-pi-effort="" hierarchy="tertiary" />}
        >
          {menu.efforts.map((level) => (
            <Choice
              chosen={level === effort}
              key={level}
              onPick={() => {
                actions.setEffort(level);
              }}
            >
              {level}
            </Choice>
          ))}
        </PopupMenu>
      )}
      <span className={styles.context} data-choco-pi-context="">
        {used === undefined ? "" : t("contextUsed", Math.round(used * 100))}
      </span>
      <MoreMenu actions={actions} />
    </div>
  );
}

function MoreMenu({ actions }: { readonly actions: SessionActions }) {
  const { t } = useMessages(messages);
  return (
    <PopupMenu
      label={<MoreHorizIcon aria-hidden />}
      trigger={<IconButton aria-label={t("more")} data-choco-pi-more="" hierarchy="tertiary" />}
    >
      {(["status", "context", "usage", "compact"] as const).map((command) => (
        <Menu.Item
          key={command}
          onClick={() => {
            actions.run(`/${command}`);
          }}
        >
          {t(command)}
        </Menu.Item>
      ))}
      <Menu.Item onClick={actions.startNew}>{t("startNew")}</Menu.Item>
      <Menu.Item onClick={actions.restart}>{t("restartFull")}</Menu.Item>
      <Menu.Item onClick={actions.handOff}>{t("handOff")}</Menu.Item>
    </PopupMenu>
  );
}
