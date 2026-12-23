import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const SLOW_CHUNKS = 600;

function chunk(content: string, finish: "stop" | null): string {
  const choices = [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }];
  return `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0, model: "scripted", choices })}\n\n`;
}

export async function scriptedModel(): Promise<{ port: number; close(): void }> {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (part: string) => {
      body += part;
    });
    request.on("end", () => {
      void answer(body);
    });
    const answer = async (asked: string): Promise<void> => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const lastSlow = asked.lastIndexOf("SLOW");
      const lastRecall = asked.lastIndexOf("RECALL");
      if (lastSlow > lastRecall)
        for (let sent = 0; sent < SLOW_CHUNKS && !response.destroyed; sent += 1) {
          response.write(chunk("tick ", null));
          await delay(100);
        }
      const code = /codeword is (\w+)/.exec(asked)?.[1] ?? "unknown";
      response.write(chunk(lastRecall >= 0 ? `The codeword is ${code}.` : "ok", "stop"));
      response.end("data: [DONE]\n\n");
    };
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("no port");
  return {
    port: address.port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
