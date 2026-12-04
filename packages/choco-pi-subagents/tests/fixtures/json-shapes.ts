import {
  arr,
  bool,
  compile,
  map,
  nul,
  num,
  obj,
  opt,
  recursive,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";

export type JsonTree = string | number | boolean | null | JsonTree[] | { [key: string]: JsonTree };

export const jsonValueValidator = compile(
  recursive<JsonTree>("JsonTree", (self) =>
    union([str(), num(), bool(), nul(), arr(self), map(self)]),
  ),
);

export const reasonValidator = compile(obj({ reason: str() }, { open: true }));

export const cancellationValidator = compile(obj({ cancellation: unknown() }, { open: true }));

export const toolSchemaValidator = compile(
  obj({ properties: map(unknown()), additionalProperties: opt(bool()) }, { open: true }),
);

export const rawLineValidator = compile(obj({ subtype: opt(str()) }, { open: true }));

export const messageLineValidator = compile(
  obj({ message: opt(obj({ content: opt(str()) }, { open: true })) }, { open: true }),
);

export const ledgerFileValidator = compile(
  obj(
    { schemaVersion: unknown(), rootSessionId: unknown(), workTasks: map(unknown()) },
    { open: true },
  ),
);

export const savedLedgerValidator = compile(
  obj(
    {
      workTasks: obj({ alpha: obj({ rounds: arr(unknown()) }, { open: true }) }, { open: true }),
    },
    { open: true },
  ),
);
