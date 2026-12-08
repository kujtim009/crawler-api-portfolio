/** Recognize the denial wrapper, not ordinary Imperva protection scripts/cookies. */
export function isImpervaBlockPage(html: string): boolean {
  if (html.length > 15000) return false;
  // Remove comments so a quoted diagnostic example cannot become a live iframe.
  const page = html.replace(/<!--[\s\S]*?-->/g, '');
  const frames = page.matchAll(/<iframe\b([^>]*)>([\s\S]*?)<\/iframe\s*>/gi);
  for (const [, attributes, fallback] of frames) {
    const id = attributes.match(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = attributes.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!id || !src || (id[1] ?? id[2] ?? id[3]).toLowerCase() !== 'main-iframe') continue;
    const url = (src[1] ?? src[2] ?? src[3]).replace(/&amp;/gi, '&');
    if (!/(?:^|\/)\_Incapsula_Resource\?/i.test(url) || !/[?&]incident_id=[^&\s]+/i.test(url)) continue;
    if (/Request\s+unsuccessful\.?\s*Incapsula\s+incident\s+ID\s*:/i.test(fallback)) return true;
  }
  return false;
}
