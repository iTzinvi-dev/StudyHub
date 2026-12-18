const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be'
]);

/** Accept only YouTube watch links. Returns the canonical URL or null. */
export function youTubeUrlOrNull(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (!YOUTUBE_HOSTS.has(host)) return null;
    return url.toString();
  } catch {
    return null;
  }
}
