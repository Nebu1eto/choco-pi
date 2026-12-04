import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { AcpConnection } from "../src/acp/session.ts";
import type {
  PiPromptDisposition,
  PiPromptHooks,
  PiRpcEvent,
  PiRpcProcessLike,
} from "../src/pi-rpc/process.ts";
import type {
  PiAvailableModels,
  PiExtensionUiResponse,
  PiMessages,
  PiPromptImage,
  PiState,
} from "../src/pi-rpc/protocol.ts";

export type AcpConnectionLike = AcpConnection;

type RecordedPrompt = {
  message: string;
  attachments: PiPromptImage[];
  respondFrame: () => void;
};

export class FakeAgentSideConnection implements AcpConnectionLike {
  readonly updates: SessionNotification[] = [];
  readonly permissionRequests: RequestPermissionRequest[] = [];
  nextPermissionResponse: RequestPermissionResponse = {
    outcome: { outcome: "selected", optionId: "allow" },
  };

  sessionUpdate(msg: SessionNotification): Promise<void> {
    this.updates.push(msg);

    return Promise.resolve();
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    this.permissionRequests.push(params);
    return Promise.resolve(this.nextPermissionResponse);
  }
}

export async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export class FakePiRpcProcess implements PiRpcProcessLike {
  private handlers: Array<(ev: PiRpcEvent) => void> = [];

  readonly prompts: RecordedPrompt[] = [];
  readonly extensionUiResponses: PiExtensionUiResponse[] = [];
  abortCount = 0;
  promptResponder: (message: string) => Promise<PiPromptDisposition> = () =>
    Promise.resolve("started");
  acknowledgeImmediately = true;

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler);
    return () => {
      this.handlers = this.handlers.filter((h) => h !== handler);
    };
  }

  emit(ev: PiRpcEvent): void {
    for (const h of this.handlers) h(ev);
  }

  async prompt(
    message: string,
    attachments: PiPromptImage[] = [],
    hooks: PiPromptHooks = {},
  ): Promise<PiPromptDisposition> {
    const respondFrame = (): void => hooks.onResponseFrame?.();
    this.prompts.push({ message, attachments, respondFrame });
    if (this.acknowledgeImmediately) respondFrame();
    const disposition = await this.promptResponder(message);
    respondFrame();
    return disposition;
  }

  abort(): Promise<void> {
    this.abortCount += 1;

    return Promise.resolve();
  }

  sendExtensionUiResponse(response: PiExtensionUiResponse): Promise<void> {
    this.extensionUiResponses.push(response);

    return Promise.resolve();
  }

  getState(): Promise<PiState> {
    return Promise.resolve({});
  }

  getAvailableModels(): Promise<PiAvailableModels> {
    return Promise.resolve({ models: [{ provider: "test", id: "model", name: "model" }] });
  }

  getMessages(): Promise<PiMessages> {
    return Promise.resolve({ messages: [] });
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AcpConnectionLike {
  return conn;
}
