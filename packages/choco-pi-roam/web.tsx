import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, CodeIcon, requestForm } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { composerPart, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { CodingPaneView } from "./coding-pane.tsx";
import { CodingPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";
import { StartSession } from "./start-session.tsx";
import { ChocoToolsKind, CommandApproval, TOOL_SWITCHES } from "./tools-contract.ts";

export default defineFacet((_host, self) => {
  self.contribute(SessionParts, [
    sidePart({
      token: CodingPane,
      title: messages.message("title"),
      icon: CodeIcon,
      component: CodingPaneView,
      keepMounted: true,
    }),
  ]);
  composerPart(self, {
    slot: "below",
    part: roamPlugin.id("start"),
    component: StartSession,
  });
  requestForm(self, CommandApproval);
  switchesPage(self, ChocoToolsKind, {
    makeRow: CheckRow,
    title: messages.message("toolsTitle"),
    icon: CodeIcon,
    switches: TOOL_SWITCHES,
    note: messages.message("toolsNote"),
    hiddenLine: messages.message("toolsHidden"),
    labels: {
      rules: { label: messages.message("rulesLabel"), line: messages.message("rulesLine") },
      guard: { label: messages.message("guardLabel"), line: messages.message("guardLine") },
      code_tools: { label: messages.message("codeLabel"), line: messages.message("codeLine") },
      web_tools: { label: messages.message("webLabel"), line: messages.message("webLine") },
      skills: { label: messages.message("skillsLabel"), line: messages.message("skillsLine") },
      delegate: {
        label: messages.message("delegateLabel"),
        line: messages.message("delegateLine"),
      },
    },
  });
  self.contribute(Translations, messages.translations);
});
