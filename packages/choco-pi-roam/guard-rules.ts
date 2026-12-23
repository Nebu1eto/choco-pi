type Risk = { readonly pattern: RegExp; readonly because: string };

const DELETES_A_FILE =
  /(?:^|[\n;&|({`]|\$\(|\b(?:then|do|else|if|while|command|exec|time|nohup)\s|\b(?:xargs|env|find)\b[^;&|\n]*?\s|\s-c\s+["'])\s*(?:\w+=\S*\s+)*\\?(?:[\w./~-]*\/)?(?:rm|unlink)(?=\s|$)/;

const RISKS: readonly Risk[] = [
  { pattern: /\bgit(\s+-\S+(\s+[^\s-]\S*)?)*\s+push\b/, because: "it publishes commits" },
  {
    pattern:
      /\bgit\b[^;&|\n]*\b(reset\b[^;&|\n]*--hard|clean\b[^;&|\n]*-\w*f|stash\s+(drop|clear))/,
    because: "it discards work Git cannot bring back",
  },
  {
    pattern: /\bgit\b[^;&|\n]*\b(checkout|restore)\b[^;&|\n]*(\s--\s|\s\.(\s|$))/,
    because: "it discards uncommitted changes",
  },
  {
    pattern: /\bgit\b[^;&|\n]*\bbranch\b[^;&|\n]*\s(-D|--delete)/,
    because: "it deletes a branch",
  },
  {
    pattern: /\brm\b[^;&|\n]*\s(-\w*[rRf]\w*|--recursive|--force)(\s|$)/,
    because: "it deletes files for good",
  },
  { pattern: DELETES_A_FILE, because: "it deletes files for good" },
  { pattern: /\bfind\b[^;\n]*\s-delete\b/, because: "it deletes files for good" },
  { pattern: /\b(sudo|doas)\b/, because: "it runs with administrator rights" },
  {
    pattern:
      /\b(npm|pnpm|yarn|bun|cargo|gem|twine|vsce|ovsx)\b[^;&|\n]*\b(publish|unpublish|yank|upload)\b/,
    because: "it publishes a package",
  },
  {
    pattern:
      /\b(gh|glab)\b[^;&|\n]*\b(create|merge|close|delete|edit|comment|review|release|workflow)\b/,
    because: "it changes something on the code host",
  },
  { pattern: /\b(docker|podman)\b[^;&|\n]*\bpush\b/, because: "it publishes an image" },
  {
    pattern:
      /\b(kubectl|helm|terraform|tofu|pulumi)\b[^;&|\n]*\b(apply|delete|destroy|install|upgrade|uninstall|up|scale|rollout)\b/,
    because: "it changes running infrastructure",
  },
  {
    pattern: /\b(vercel|netlify|fly|flyctl|wrangler|firebase)\b[^;&|\n]*\b(deploy|publish|--prod)/,
    because: "it deploys",
  },
  {
    pattern: /\b(curl|wget)\b[^;&\n]*\|\s*(sudo\s+)?(ba|z|da|fi)?sh\b/,
    because: "it runs a downloaded script",
  },
  {
    pattern: /\b(mkfs|shred|diskutil\s+erase|dd\s+[^;&|\n]*\bof=)/,
    because: "it can erase a disk",
  },
];

export function riskOf(command: string): string | undefined {
  const joined = command.replaceAll(/\\\r?\n/g, " ");
  return RISKS.find(({ pattern }) => pattern.test(joined))?.because;
}
