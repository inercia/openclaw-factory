/** Return a line from its first progress token, discarding only leading noise. */
export function progressMarkerSource(text: string): string | undefined {
  const marker = /progress\s*:/i.exec(text);
  if (!marker) return undefined;
  const prefix = text.slice(0, marker.index);
  const trimmedPrefix = prefix.trimEnd();
  const isNoise = trimmedPrefix.length === 0 || /[^\p{L}\p{N}]$/u.test(trimmedPrefix);
  return isNoise ? text.slice(marker.index) : undefined;
}
