/** UI defaults and permission selection helpers shared by the creation form. */
export function createDefaultTokenName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `api-key-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function resolveTokenExpiry(
  mode: 'never' | 'custom', days: number, previous: number | undefined, edited: boolean, now = Date.now(),
): number {
  if (previous !== undefined && !edited) return previous;
  return mode === 'never' ? -1 : Math.floor(now / 1000) + days * 86400;
}

/** Selecting search results must keep selections outside the current search. */
export function selectVisibleModels(selected: string[], visible: string[]): string[] {
  return [...new Set([...selected, ...visible])];
}
