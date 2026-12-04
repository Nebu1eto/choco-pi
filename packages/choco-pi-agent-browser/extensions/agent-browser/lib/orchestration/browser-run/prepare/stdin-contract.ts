function isPasswordStdinAuthSave(options: { command?: string; commandTokens: string[] }): boolean {
  return (
    options.command === "auth" &&
    options.commandTokens[1] === "save" &&
    options.commandTokens.includes("--password-stdin")
  );
}

export function getExactSensitiveStdinValues(options: {
  command?: string;
  commandTokens: string[];
  stdin?: string;
}): string[] {
  if (options.stdin === undefined || !isPasswordStdinAuthSave(options)) {
    return [];
  }
  return [
    ...new Set(
      [options.stdin, options.stdin.trimEnd(), options.stdin.trim()].filter(
        (value) => value.length > 0,
      ),
    ),
  ];
}

export function validateStdinCommandContract(options: {
  command?: string;
  commandTokens: string[];
  stdin?: string;
}): string | undefined {
  if (options.stdin === undefined) {
    return undefined;
  }
  if (options.command === "batch") {
    return undefined;
  }
  if (options.command === "eval" && options.commandTokens.includes("--stdin")) {
    return undefined;
  }
  if (isPasswordStdinAuthSave(options)) {
    return undefined;
  }
  const commandLabel = options.command ? `\`${options.command}\`` : "the requested command";
  return `agent_browser stdin is only supported for \`batch\`, \`eval --stdin\`, and \`auth save --password-stdin\`; remove stdin from ${commandLabel} or use one of those command forms.`;
}
