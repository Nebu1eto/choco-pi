import { bool, method, obj, Server, SessionId, str } from "@earendil-works/pi-roam/v1";
import { CodingQueue, CodingView, DialogAnswer, MessageTiming } from "./coding-view.ts";
import { roamPlugin } from "./plugin.ts";

const MESSAGE_MAX = 200_000;

export const Coding = roamPlugin.remote("coding", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { view: CodingView },
  methods: {
    start: method(obj({})),
    send: method(obj({ text: str({ min: 1, max: MESSAGE_MAX }), timing: MessageTiming })),
    interrupt: method(obj({}), CodingQueue),
    answer: method(obj({ dialog: str(), answer: DialogAnswer }), bool()),
    stop: method(obj({})),
    restart: method(obj({})),
  },
});
