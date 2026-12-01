/**
 * Fractional order keys for the sidebar's Pinned section. Keys are lowercase
 * digit strings compared as plain strings; a smaller key sorts higher. Shared
 * so the server places an agent-issued pin the same way a client pin is placed.
 */
const PIN_ORDER_DIGITS = "abcdefghijklmnopqrstuvwxyz";
/** Prefix of a tier that sorts before every plain key (see `activeThreadSortKey`). */
export const LEADING_ORDER_TIER = "0";

function isValidPinOrderKey(key: string): boolean {
  if (key.startsWith(LEADING_ORDER_TIER)) key = key.slice(LEADING_ORDER_TIER.length);
  if (key.length === 0) return false;
  for (const char of key) {
    if (!PIN_ORDER_DIGITS.includes(char)) return false;
  }
  // A trailing minimum digit would leave no room to sort a key immediately
  // before this one; generators never produce it, so treat it as corrupt.
  return key.at(-1) !== PIN_ORDER_DIGITS[0];
}

/** Midpoint of two digit strings interpreted as fractions in (0, 1).
    "" stands for the open bound on either side. Requires a < b. */
function pinOrderMidpoint(a: string, b: string): string {
  if (b !== "" && a >= b) throw new Error("pinOrderMidpoint: bounds out of order");
  if (b !== "") {
    let n = 0;
    while ((a.charAt(n) || PIN_ORDER_DIGITS[0]) === b.charAt(n)) n += 1;
    if (n > 0) return b.slice(0, n) + pinOrderMidpoint(a.slice(n), b.slice(n));
  }
  const digitA = a === "" ? 0 : PIN_ORDER_DIGITS.indexOf(a.charAt(0));
  const digitB = b === "" ? PIN_ORDER_DIGITS.length : PIN_ORDER_DIGITS.indexOf(b.charAt(0));
  if (digitB - digitA > 1) {
    return PIN_ORDER_DIGITS.charAt(Math.round((digitA + digitB) / 2));
  }
  if (b.length > 1) return b.charAt(0);
  return PIN_ORDER_DIGITS.charAt(digitA) + pinOrderMidpoint(a.slice(1), "");
}

/** Key that sorts strictly between two neighbors; null bounds mean "top of
    the pinned block" / "bottom of the keyed run". Returns null instead of
    throwing when existing keys are corrupt or out of order — callers fall
    back to rewriting the section. */
export function pinOrderKeyBetween(before: string | null, after: string | null): string | null {
  const a = before ?? "";
  const b = after ?? "";
  if (a !== "" && !isValidPinOrderKey(a)) return null;
  if (b !== "" && !isValidPinOrderKey(b)) return null;
  if (b !== "" && a >= b) return null;
  const tier = LEADING_ORDER_TIER;
  if (b.startsWith(tier))
    return tier + pinOrderMidpoint(a.slice(tier.length), b.slice(tier.length));
  if (a.startsWith(tier)) return tier + pinOrderMidpoint(a.slice(tier.length), "");
  return pinOrderMidpoint(a, b);
}

/** Key for a newly pinned thread at the top of the pinned run: before the
    smallest existing key, or a fresh key when there is none. Null when the
    smallest key is corrupt; callers then send no key. */
export function topOfPinnedRunOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let firstKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null) continue;
    if (firstKey === null || key < firstKey) firstKey = key;
  }
  return pinOrderKeyBetween(null, firstKey);
}

/** Whether a pin order key belongs to the leading tier that sorts ahead of
    every standard key. Corrupt keys are classified by prefix alone. */
export function isLeadingPinTierKey(key: string | null | undefined): boolean {
  return key != null && key.startsWith(LEADING_ORDER_TIER);
}

/** Key for a newly pinned thread at the top of the standard tier: directly
    below every leading-tier pin, ahead of the smallest standard key. Null
    when the smallest standard key is corrupt; callers then send no key. */
export function topOfStandardPinTierOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let firstStandardKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null || isLeadingPinTierKey(key)) continue;
    if (firstStandardKey === null || key < firstStandardKey) firstStandardKey = key;
  }
  return pinOrderKeyBetween(null, firstStandardKey);
}

/** Key for a thread promoted to the bottom of the leading tier: below every
    existing leading-tier key, still ahead of every standard key. */
export function bottomOfLeadingPinTierOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let lastLeadingKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null || !isLeadingPinTierKey(key) || !isValidPinOrderKey(key)) continue;
    if (lastLeadingKey === null || key > lastLeadingKey) lastLeadingKey = key;
  }
  if (lastLeadingKey === null) return LEADING_ORDER_TIER + pinOrderKeyBetween(null, null);
  return pinOrderKeyBetween(lastLeadingKey, null);
}

/** Key for a newly pinned thread just below the top of the pinned run, so a
    hand-placed top pin stays first: no keys → a fresh key, one key → after it,
    more → between the two smallest, duplicate smallest → the top-of-run key.
    Null when the keys needed for placement are corrupt; callers send no key. */
export function secondInPinnedRunOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let firstKey: string | null = null;
  let secondKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null) continue;
    if (firstKey === null || key < firstKey) {
      secondKey = firstKey;
      firstKey = key;
    } else if (secondKey === null || key < secondKey) {
      secondKey = key;
    }
  }
  if (firstKey === null || firstKey === secondKey) return pinOrderKeyBetween(null, firstKey);
  return secondKey === null
    ? pinOrderKeyBetween(firstKey, null)
    : pinOrderKeyBetween(firstKey, secondKey);
}

export function generateSpreadPinOrderKeys(count: number): string[] {
  let width = 2;
  let space = PIN_ORDER_DIGITS.length ** width;
  while (space <= (count + 1) * 2) {
    width += 1;
    space *= PIN_ORDER_DIGITS.length;
  }
  const step = space / (count + 1);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let value = Math.round(step * (i + 1));
    if (value % PIN_ORDER_DIGITS.length === 0) value += 1;
    let key = "";
    for (let digit = 0; digit < width; digit += 1) {
      key = PIN_ORDER_DIGITS.charAt(value % PIN_ORDER_DIGITS.length) + key;
      value = Math.floor(value / PIN_ORDER_DIGITS.length);
    }
    keys.push(key);
  }
  return keys;
}
