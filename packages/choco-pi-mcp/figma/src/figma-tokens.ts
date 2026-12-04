import { asFigmaRecord, figmaString, isStringValue, type FigmaValue } from "./figma-values.ts";

export interface FigmaTokenMap {
  styles: Record<string, { key?: string; name: string; type?: string; description?: string }>;
  variables: Record<
    string,
    { key?: string; name: string; collectionName?: string; resolvedType?: string }
  >;
  collections: Record<string, { name: string; modes?: Array<{ modeId: string; name: string }> }>;
  warnings: string[];
}

function collectStyles(stylesResponse: FigmaValue): FigmaTokenMap["styles"] {
  const styles: FigmaTokenMap["styles"] = {};
  for (const style of getNestedArray(stylesResponse, ["meta", "styles"])) {
    const record = asFigmaRecord(style);
    const id = stringValue(record.node_id) ?? stringValue(record.nodeId) ?? stringValue(record.key);
    if (!id) continue;
    styles[id] = {
      key: stringValue(record.key),
      name: figmaString(record.name ?? id),
      type: stringValue(record.style_type) ?? stringValue(record.styleType),
      description: stringValue(record.description),
    };
  }
  return styles;
}

function collectionModes(modes: FigmaValue): Array<{ modeId: string; name: string }> | undefined {
  if (!Array.isArray(modes)) return undefined;
  return modes.map((mode) => ({
    modeId: figmaString(asFigmaRecord(mode).modeId ?? asFigmaRecord(mode).mode_id ?? ""),
    name: figmaString(asFigmaRecord(mode).name ?? "Mode"),
  }));
}

function collectCollections(rawCollections: FigmaValue): FigmaTokenMap["collections"] {
  const collections: FigmaTokenMap["collections"] = {};
  for (const [collectionId, raw] of Object.entries(asFigmaRecord(rawCollections))) {
    const record = asFigmaRecord(raw);
    collections[collectionId] = {
      name: figmaString(record.name ?? collectionId),
      modes: collectionModes(record.modes),
    };
  }
  return collections;
}

function collectVariables(
  rawVariables: FigmaValue,
  collections: FigmaTokenMap["collections"],
): FigmaTokenMap["variables"] {
  const variables: FigmaTokenMap["variables"] = {};
  for (const [variableId, raw] of Object.entries(asFigmaRecord(rawVariables))) {
    const record = asFigmaRecord(raw);
    const collectionId =
      stringValue(record.variableCollectionId) ?? stringValue(record.variable_collection_id);
    variables[variableId] = {
      key: stringValue(record.key),
      name: figmaString(record.name ?? variableId),
      collectionName: collectionId ? collections[collectionId]?.name : undefined,
      resolvedType: stringValue(record.resolvedType) ?? stringValue(record.resolved_type),
    };
  }
  return variables;
}

export function buildFigmaTokenMap(
  stylesResponse: FigmaValue,
  variablesResponse: FigmaValue,
): FigmaTokenMap {
  const warnings: string[] = [];
  const styles = collectStyles(stylesResponse);
  const meta = asFigmaRecord(asFigmaRecord(variablesResponse).meta ?? variablesResponse);
  const collections = collectCollections(meta.variableCollections ?? meta.variable_collections);
  const variables = collectVariables(meta.variables, collections);
  if (!Object.keys(styles).length)
    warnings.push("No named styles were available to resolve style IDs.");
  if (!Object.keys(variables).length)
    warnings.push("No local variables were available to resolve variable IDs.");
  return { styles, variables, collections, warnings };
}

function getNestedArray(value: FigmaValue, path: readonly string[]): FigmaValue[] {
  let current = value;
  for (const segment of path) current = asFigmaRecord(current)[segment];
  return Array.isArray(current) ? current : [];
}

function stringValue(value: FigmaValue): string | undefined {
  return isStringValue(value) ? value : undefined;
}
