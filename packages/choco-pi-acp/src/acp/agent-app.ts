import {
  agent,
  methods,
  RequestError,
  type AgentApp,
  type AgentContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { PiAcpAgent, type PiAcpAgentConfig } from "./agent.ts";
import type { AcpConnection } from "./session.ts";

type ElicitationSupport = {
  form: boolean;
};

type CreateElicitation = (request: CreateElicitationRequest) => Promise<CreateElicitationResponse>;

export type PiAcpAgentAppOptions = {
  config?: PiAcpAgentConfig;
  onAgent?: (agent: PiAcpAgent) => void;
};

function clientSupportsFormElicitation(params: InitializeRequest): boolean {
  const form = params.clientCapabilities?.elicitation?.form;
  return form !== undefined && form !== null;
}

class ClientAcpConnection implements AcpConnection {
  readonly #client: AgentContext;
  readonly #elicitation: ElicitationSupport;

  constructor(client: AgentContext, elicitation: ElicitationSupport) {
    this.#client = client;
    this.#elicitation = elicitation;
  }

  sessionUpdate(params: SessionNotification): Promise<void> {
    return this.#client.notify(methods.client.session.update, params);
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return this.#client.request(methods.client.session.requestPermission, params);
  }

  get unstable_createElicitation(): CreateElicitation | undefined {
    if (!this.#elicitation.form) return undefined;
    const client = this.#client;
    return (request) => client.request(methods.client.elicitation.create, request);
  }
}

export function createPiAcpAgentApp(options: PiAcpAgentAppOptions = {}): AgentApp {
  const elicitation: ElicitationSupport = { form: false };
  let connectedAgent: PiAcpAgent | null = null;

  const requireAgent = (): PiAcpAgent => {
    if (connectedAgent === null) {
      throw RequestError.internalError({}, "Pi ACP agent is not connected");
    }
    return connectedAgent;
  };

  return agent({ name: "choco-pi-acp" })
    .onConnect((connection) => {
      if (connectedAgent !== null) {
        throw new Error("A Pi ACP agent app serves exactly one connection");
      }
      const piAgent = new PiAcpAgent(
        new ClientAcpConnection(connection.client, elicitation),
        options.config,
      );
      connectedAgent = piAgent;
      options.onAgent?.(piAgent);
    })
    .onRequest(methods.agent.initialize, ({ params }) => {
      const piAgent = requireAgent();
      elicitation.form = clientSupportsFormElicitation(params);
      return piAgent.initialize(params);
    })
    .onRequest(methods.agent.authenticate, ({ params }) => requireAgent().authenticate(params))
    .onRequest(methods.agent.session.new, ({ params }) => requireAgent().newSession(params))
    .onRequest(methods.agent.session.load, ({ params }) => requireAgent().loadSession(params))
    .onRequest(methods.agent.session.list, ({ params }) => requireAgent().listSessions(params))
    .onRequest(methods.agent.session.delete, ({ params }) => requireAgent().deleteSession(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => requireAgent().prompt(params))
    .onRequest(methods.agent.session.setMode, ({ params }) => requireAgent().setSessionMode(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
      requireAgent().setSessionConfigOption(params),
    )
    .onNotification(methods.agent.session.cancel, ({ params }) => requireAgent().cancel(params));
}
