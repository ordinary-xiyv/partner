export function parseTokenModelLimits(raw?: string): string[] {
  if (!raw?.trim()) return [];
  let names: unknown;
  try { names = raw.trim().startsWith('[') ? JSON.parse(raw) : raw.split(','); }
  catch { return []; }
  if (!Array.isArray(names)) return [];
  return [...new Set(names.filter((name): name is string => typeof name === 'string').map((name) => name.trim()).filter(Boolean))];
}

export function serializeTokenModelLimits(enabled: boolean, names: string[], previous?: string): string {
  if (!enabled) return '';
  const normalized = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  const oldNames = parseTokenModelLimits(previous);
  // Merely changing a Key's name/quota must not reinterpret a legacy CSV rule.
  if (previous && oldNames.length === normalized.length && oldNames.every((name) => normalized.includes(name))) return previous;
  return JSON.stringify(normalized);
}
