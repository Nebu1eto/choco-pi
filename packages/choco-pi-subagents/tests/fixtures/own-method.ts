export function ownMethod<Owner extends {}, Name extends keyof Owner>(
  owner: Owner,
  name: Name,
): Owner[Name] {
  const descriptor: TypedPropertyDescriptor<Owner[Name]> | undefined =
    Object.getOwnPropertyDescriptor(owner, name);
  const value = descriptor?.value;
  if (value === undefined) throw new Error(`Missing own method ${String(name)}`);
  return value;
}
