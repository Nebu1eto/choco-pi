import {
  isRuntimeArray,
  isRuntimeRecord,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

const DECLARABLE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

const LITERAL_KEYWORDS: ReadonlySet<string> = new Set(["const", "enum", "default", "examples"]);

export function isInputSchemaDeclarable(schema: RuntimeValue): boolean {
  if (isRuntimeArray(schema)) return schema.every(isInputSchemaDeclarable);
  if (!isRuntimeRecord(schema)) return true;
  return Object.entries(schema).every(([key, value]) => {
    if (key === "properties" && isRuntimeRecord(value)) {
      return Object.entries(value).every(
        ([name, property]) =>
          DECLARABLE_PROPERTY_NAME.test(name) && isInputSchemaDeclarable(property),
      );
    }
    return LITERAL_KEYWORDS.has(key) || isInputSchemaDeclarable(value);
  });
}
