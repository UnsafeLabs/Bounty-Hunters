export function shouldShowUpdate(info: { version: string }, store: { get: (key: string) => any }): boolean {
  const skippedVersion = store.get('skippedVersion');
  if (skippedVersion === info.version) {
    return false;
  }

  const deferredUntil = store.get('deferredUntil');
  if (deferredUntil && Date.now() < deferredUntil) {
    return false;
  }

  return true;
}