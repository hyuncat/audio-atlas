export class NoiseQuery {
  static noiseRequest<Cutoff extends number | 'preset'>(input: string, cutoff: Cutoff): {text:string; threshold:number|Cutoff|null; direction:'min'|'max'} | undefined {
    const preset = this.noisePreset(input);
    if (preset) return {text:'', threshold:preset === 'all' ? null : cutoff, direction:preset === 'clean' ? 'max' : 'min'};
    const number = /^(?:noisiness|noise score)\s*(at least|at most|>=|<=|≥|≤)\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+))(?:(?:\s+and\s+|,\s*)(.+))?$/i.exec(input);
    if (number) {
      const threshold = Number(number[2]);
      if (threshold < 0 || threshold > 1) throw Error('Choose a noisiness score between 0 and 1.');
      return {text:number[3] || '', threshold, direction:/^(at most|<=|≤)$/i.test(number[1]) ? 'max' : 'min'};
    }
    const trailing = /^(.+?)(?:,\s*|\s+(?:with|and)\s+)(.+)$/i.exec(input);
    if (trailing && !/\b(?:about|discuss\w*|mention\w*)\b/i.test(trailing[1])) {
      const tailPreset = this.noisePreset(trailing[2]);
      if (tailPreset === 'clean' || tailPreset === 'noisy') {
        return {text:trailing[1], threshold:cutoff, direction:tailPreset === 'clean' ? 'max' : 'min'};
      }
    }
    const modifier = /^(?:find |show )?(noisy|clean)\s+(?:(?:clips?|recordings?)\s+(?:with|containing)\s+)?(.+)$/i.exec(input);
    if (modifier) return {text:modifier[2], threshold:cutoff, direction:modifier[1].toLowerCase() === 'clean' ? 'max' : 'min'};
  }

  static noisePreset(text: string): 'noisy' | 'clean' | 'all' | undefined {
    const phrase = text.toLowerCase().trim().replace(/^(?:find|show|play)(?: me)?\s+/, '').replace(/[.!?]+$/, '');
    if (/^(?:noisy(?: (?:clips|recordings|audio|speech))?|(?:(?:clips?|recordings?) (?:with|containing) )?(?:high |noticeable )?background noise)$/.test(phrase)) return 'noisy';
    if (/^(?:clean(?: (?:clips|recordings|audio|speech))?|(?:(?:clips?|recordings?) with )?low (?:background )?noise)$/.test(phrase)) return 'clean';
    if (/^(?:all (?:clips|recordings|audio)|everything)$/.test(phrase)) return 'all';
  }
}
