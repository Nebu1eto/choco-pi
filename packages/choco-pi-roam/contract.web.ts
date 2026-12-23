import { plugin } from "@earendil-works/pi-roam/v1/web";

const roamWeb = plugin("chocopi.roam");

export const CodingPane = roamWeb.sidePart<undefined>("pane");
export const JustMade = roamWeb.pageSlot<string>("just-made", { initial: "" });
export const JUST_MADE = "session";
