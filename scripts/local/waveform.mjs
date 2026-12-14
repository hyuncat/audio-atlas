// AMI's headset mixes are PCM WAVs. Read only the 30 seconds visible in a waveform tile.
import {open} from 'node:fs/promises';

export class WaveformTile {
  static async read(path, tile) {
    const file = await open(path, 'r');
    try {
      const header = Buffer.alloc(16);
      await file.read(header, 0, 12, 0);
      if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
        throw Error('Expected a WAV file');
      }
      let offset = 12, rate = 0;
      while ((await file.read(header, 0, 8, offset)).bytesRead === 8) {
        const type = header.toString('ascii', 0, 4), size = header.readUInt32LE(4);
        offset += 8;
        if (type === 'fmt ') {
          if (size < 16 || (await file.read(header, 0, 16, offset)).bytesRead !== 16 ||
              header.readUInt16LE(0) !== 1 || header.readUInt16LE(2) !== 1 || header.readUInt16LE(14) !== 16) {
            throw Error('Expected mono 16-bit PCM');
          }
          rate = header.readUInt32LE(4);
        }
        if (type === 'data' && rate > 0 && rate <= 192000) {
          const first = tile * 30 * rate;
          const frames = Math.min(30 * rate, Math.floor(size / 2) - first);
          if (frames <= 0) return [];
          const samples = Buffer.alloc(frames * 2);
          const {bytesRead} = await file.read(samples, 0, samples.length, offset + first * 2);
          if (bytesRead !== samples.length) throw Error('Incomplete WAV file');
          const levels = [];
          const window = Math.max(1, Math.round(rate * .025));
          for (let start = 0; start < frames; start += window) {
            const end = Math.min(start + window, frames);
            let sum = 0;
            for (let i = start; i < end; i++) sum += samples.readInt16LE(2*i) ** 2;
            const rms = Math.sqrt(sum / (end - start));
            levels.push(Math.round(100 * Math.min(1, (rms / 8192) ** .65)));
          }
          return levels;
        }
        offset += size + size % 2;
      }
      throw Error('Missing PCM samples');
    } finally {
      await file.close();
    }
  }
}
