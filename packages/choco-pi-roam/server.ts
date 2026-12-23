import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveCodingHost } from "./coding-host.ts";
import { serveCoding } from "./coding-object.ts";
import { serveCodingStarts } from "./coding-starts.ts";
import { serveStore } from "./store.ts";

export default defineFacet((host) => {
  serveStore(host);
  serveCodingHost(host);
  serveCoding(host);
  serveCodingStarts(host);
});
