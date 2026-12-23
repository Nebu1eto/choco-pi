import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveCodingHost } from "./coding-host.ts";
import { serveCoding } from "./coding-object.ts";
import { serveCodingStarts } from "./coding-starts.ts";
import { serveStore } from "./store.ts";
import { serveTools } from "./tools-server.ts";

export default defineFacet((host, self) => {
  serveStore(host);
  serveCodingHost(host);
  serveCoding(host);
  serveCodingStarts(host);
  serveTools(host, self);
});
