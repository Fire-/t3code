const STORAGE_KEY = "t3code:share-after-pairing";

/** Pairing replaces the address and reloads the page, so a waiting share is remembered here. */
export function rememberShareForPairing(location: {
  readonly pathname: string;
  readonly searchStr: string;
}): void {
  if (location.pathname !== "/share") return;
  try {
    sessionStorage.setItem(STORAGE_KEY, location.searchStr);
  } catch {
    // The share still waits in the inbox at /share.
  }
}

/** Where to go once paired: the share that was waiting, or home. */
export function takePathAfterPairing(): string {
  try {
    const search = sessionStorage.getItem(STORAGE_KEY);
    sessionStorage.removeItem(STORAGE_KEY);
    return search === null ? "/" : `/share${search}`;
  } catch {
    return "/";
  }
}
