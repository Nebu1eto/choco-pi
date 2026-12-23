import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CodeIcon } from "@earendil-works/pi-roam/v1/web";
import { composerPart, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { CodingPaneView } from "./coding-pane.tsx";
import { CodingPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";
import { StartSession } from "./start-session.tsx";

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
  self.contribute(Translations, messages.translations);
});
