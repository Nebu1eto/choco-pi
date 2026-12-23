import { idOf, type PiRoamPrincipal, type Self } from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";

export function thisDevice(self: Pick<Self<PiRoamPrincipal>, "derive" | "get">) {
  const one = self.get(OneThing, { kind: ThisDevice.name });
  return self.derive(
    [one.thing],
    ([thing]) => idOf(Machine, { thing, kind: ThisDevice.name, implements: Machine.name }) ?? null,
  );
}
