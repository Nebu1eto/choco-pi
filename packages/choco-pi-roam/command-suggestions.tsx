import { Composer, Text } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type { CodingMenu } from "./coding-view.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

const TRIGGERS = [{ character: "/", position: "start" }] as const;
const SHOWN = 30;

function matching(commands: CodingMenu["commands"], query: string): CodingMenu["commands"] {
  if (commands.some(({ name }) => name === query)) return [];
  const wanted = query.toLowerCase();
  const starting = commands.filter(({ name }) => name.toLowerCase().startsWith(wanted));
  const containing = commands.filter(
    (command) => !starting.includes(command) && command.name.toLowerCase().includes(wanted),
  );
  return [...starting, ...containing].slice(0, SHOWN);
}

export function CommandSuggestions({ commands }: { readonly commands: CodingMenu["commands"] }) {
  const { t } = useMessages(messages);
  const actions = Composer.useActions();
  const match = Composer.useSuggestionMatch(TRIGGERS);
  const items = match === null ? [] : matching(commands, match.query);
  return (
    <Composer.Suggestions
      match={match}
      onItemPick={(item, { range }) => {
        actions.insert(`/${item.name} `, { at: range });
      }}
      results={match === null ? undefined : { match, items }}
    >
      <Composer.SuggestionPortal>
        <Composer.SuggestionPositioner>
          <Composer.SuggestionPopup>
            <Composer.SuggestionList aria-label={t("commands")} data-choco-pi-commands="">
              {items.map(({ name, description }, index) => (
                <Composer.SuggestionItem index={index} key={name}>
                  <span className={styles.command}>
                    <span>/{name}</span>
                    <Text className={styles.commandText}>{description}</Text>
                  </span>
                </Composer.SuggestionItem>
              ))}
            </Composer.SuggestionList>
          </Composer.SuggestionPopup>
        </Composer.SuggestionPositioner>
      </Composer.SuggestionPortal>
    </Composer.Suggestions>
  );
}
