const openDialogs = new Set<() => void>();

export function registerDialogClose(close: () => void): () => void {
  openDialogs.add(close);
  return () => openDialogs.delete(close);
}

export function closeOpenDialogs(): void {
  for (const close of openDialogs) close();
}

export async function runDialogCommand<Result>(
  open: (isCurrent: () => boolean) => Promise<Result>,
): Promise<Result> {
  let current = true;
  const unregister = registerDialogClose(() => {
    current = false;
  });
  try {
    return await open(() => current);
  } finally {
    unregister();
  }
}
