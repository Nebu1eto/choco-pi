import type { ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { PlainTheme as HostPlainTheme } from "../../../../tests/helpers/host-fixtures.ts";

export class PlainTheme extends HostPlainTheme {
  override getFgAnsi(_color: ThemeColor): string {
    return "";
  }

  override getBgAnsi(_color: ThemeBg): string {
    return "";
  }
}
