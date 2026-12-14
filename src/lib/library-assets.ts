export const staticLibrary = import.meta.env.PUBLIC_STATIC_LIBRARY === '1';

export function mediaUrl(base: URL, media: string, meeting: boolean) {
  const manifest = staticLibrary && meeting ? '/segments.json' : '';
  return new URL('library-assets/media/' + media + manifest, base);
}
