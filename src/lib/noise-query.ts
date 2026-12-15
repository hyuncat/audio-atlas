export class NoiseQuery {
  // Old bookmarks stored an inverted 0–1 threshold in "noise"; new ones use "noiseMos".
  static saved(params: URLSearchParams): {threshold: number | 'preset' | null; direction: 'min' | 'max'} {
    const mos = params.get('noiseMos');
    const saved = mos ?? params.get('noise');
    const legacy = mos === null && saved !== null;
    let direction: 'min' | 'max' = params.get('direction') === 'max' ? 'max' : 'min';
    if (legacy) direction = direction === 'min' ? 'max' : 'min';
    if (saved === null || saved === 'preset') return {threshold:saved, direction};
    const n = Number(saved);
    const threshold = legacy ? 5 - 4 * n : n;
    if (!saved.trim() || !Number.isFinite(threshold) || threshold < 1 || threshold > 5)
      throw Error('Choose a noisiness score between 1 and 5.');
    return {threshold, direction};
  }

  static noiseRequest<Cutoff extends number | 'preset'>(input: string, cutoff: Cutoff): {text:string; threshold:number|Cutoff|null; direction:'min'|'max'} | undefined {
    const preset = this.noisePreset(input);
    if (preset) return {text:'', threshold:preset === 'all' ? null : cutoff, direction:preset === 'noisy' ? 'max' : 'min'};
    const number = /^(?:noisiness|(?:subjective )?noise score(?: \(nisqa\))?)\s*(at least|at most|>=|<=|≥|≤)\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+))(?:(?:\s+and\s+|,\s*)(.+))?$/i.exec(input);
    if (number) {
      const threshold = Number(number[2]);
      if (threshold < 1 || threshold > 5) throw Error('Choose a noisiness score between 1 and 5.');
      return {text:number[3] || '', threshold, direction:/^(at most|<=|≤)$/i.test(number[1]) ? 'max' : 'min'};
    }
    const trailing = /^(.+?)(?:,\s*|\s+(?:with|and)\s+)(.+)$/i.exec(input);
    if (trailing && !/\b(?:about|discuss\w*|mention\w*)\b/i.test(trailing[1])) {
      const tailPreset = this.noisePreset(trailing[2]);
      if (tailPreset === 'clean' || tailPreset === 'noisy') {
        return {text:trailing[1], threshold:cutoff, direction:tailPreset === 'noisy' ? 'max' : 'min'};
      }
    }
    const modifier = /^(?:find |show )?(noisy|clean)\s+(?:(?:clips?|recordings?)\s+(?:with|containing)\s+)?(.+)$/i.exec(input);
    if (modifier) return {text:modifier[2], threshold:cutoff, direction:modifier[1].toLowerCase() === 'noisy' ? 'max' : 'min'};
  }

  static noisePreset(text: string): 'noisy' | 'clean' | 'all' | undefined {
    const phrase = text.toLowerCase().trim().replace(/^(?:find|show|play)(?: me)?\s+/, '').replace(/[.!?]+$/, '');
    if (/^(?:noisy(?: (?:clips|recordings|audio|speech))?|(?:(?:clips?|recordings?) (?:with|containing) )?(?:high |noticeable )?background noise)$/.test(phrase)) return 'noisy';
    if (/^(?:clean(?: (?:clips|recordings|audio|speech))?|(?:(?:clips?|recordings?) with )?low (?:background )?noise)$/.test(phrase)) return 'clean';
    if (/^(?:all (?:clips|recordings|audio)|everything)$/.test(phrase)) return 'all';
  }
}
