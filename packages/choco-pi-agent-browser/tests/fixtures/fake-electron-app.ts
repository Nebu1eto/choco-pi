import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

import { hasRuntimeType } from "../../extensions/agent-browser/lib/parsing.ts";

const PROFILE_FLAG = "--user-data-dir=";
const profile = process.argv.find((value) => value.startsWith(PROFILE_FLAG));
if (!profile) throw new Error("fake Electron app needs a profile directory");

const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("connection", "close");
  response.end(
    request.url === "/json/version"
      ? JSON.stringify({ Browser: "Fake/1.0", "Protocol-Version": "1.3" })
      : JSON.stringify([
          { id: "page-1", title: "Fake", type: "page", url: "app://fake/index.html" },
        ]),
  );
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || hasRuntimeType(address, "string"))
    throw new Error("fake Electron app did not get a TCP port");
  void writeFile(
    join(profile.slice(PROFILE_FLAG.length), "DevToolsActivePort"),
    String(address.port) + "\n/devtools/browser/fake\n",
  );
});
