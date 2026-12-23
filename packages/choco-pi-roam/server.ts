import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { controlPluginName } from "./built-ins.ts";
import { roamPlugin } from "./plugin.ts";
import { roamVersionProblem } from "./roam-target.ts";

export default defineFacet((host) => {
  contribute(host, roamPlugin.id("compatibility"), (self) => {
    const { plugins } = self.registry(ServerRuntime).value;
    const problem = roamVersionProblem(plugins.rows().byName(controlPluginName)?.manifest?.version);
    if (problem !== undefined) throw new Error(problem);
  });
});
