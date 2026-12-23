import {
  arr,
  bool,
  listOf,
  method,
  nullable,
  obj,
  oneOf,
  Server,
  SessionId,
  str,
  WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
  CodingMenu,
  CodingQueue,
  CodingView,
  DialogAnswer,
  MessageTiming,
  TranscriptRow,
} from "./coding-view.ts";
import { roamPlugin } from "./plugin.ts";

const MESSAGE_MAX = 200_000;

export const Coding = roamPlugin.remote("coding", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { view: CodingView, menu: CodingMenu, rows: listOf(TranscriptRow) },
  methods: {
    start: method(obj({})),
    more: method(obj({})),
    send: method(obj({ text: str({ min: 1, max: MESSAGE_MAX }), timing: MessageTiming })),
    interrupt: method(obj({}), CodingQueue),
    takeUnsent: method(obj({}), arr(str())),
    answer: method(obj({ dialog: str(), answer: DialogAnswer }), bool()),
    stop: method(obj({})),
    setModel: method(obj({ provider: str(), id: str() })),
    setEffort: method(obj({ level: str() })),
    stopWork: method(obj({ kind: oneOf("subagent", "shell"), id: str() })),
    trust: method(obj({})),
    decide: method(obj({ id: str(), allow: bool() })),
    startNew: method(obj({})),
    handOff: method(obj({}), obj({ command: str() })),
    restart: method(obj({})),
  },
});

export const CodingStarts = roamPlugin.remote("starts", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { device: nullable(MachineId) },
  methods: {
    make: method(
      obj({ place: WorkspaceId, folder: str({ min: 1, max: 4_096 }) }),
      obj({ session: SessionId }),
    ),
  },
});
