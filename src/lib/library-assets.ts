export const staticLibrary = import.meta.env.PUBLIC_STATIC_LIBRARY === '1';

export function mediaUrl(base: URL, media: string, meeting: boolean) {
  const manifest = staticLibrary && meeting ? '/segments.json' : '';
  return new URL('library-assets/media/' + media + manifest, base);
}

export async function waveformTile(base: URL, media: string, tile: number, signal?: AbortSignal): Promise<number[]> {
  const file = staticLibrary ? tile + '.json' : String(tile);
  const response = await fetch(new URL('library-assets/waveform/' + media + '/' + file, base), {signal});
  if (!response.ok) throw Error('Waveform unavailable');
  return response.json();
}
