import measuredMeeting from './measured-meeting.json';
import es2002a from './meeting.json';
import laughter from './laughter.json';

const ami = {
  id: 'ami',
  name: 'AMI Meeting Corpus',
  url: 'https://groups.inf.ed.ac.uk/ami/corpus/',
  license: { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/', notice: 'AMI-LICENCE.txt' },
  overlapMethod: 'AMI supplies a human transcript for each speaker and estimates word boundaries using forced alignment. David Search marks intervals where two or more speakers’ word times coincide. Pauses within an aligned word can count toward the displayed duration.',
  methodUrl: 'https://groups.inf.ed.ac.uk/ami/corpus/transcription.shtml',
};

export const recordings = [{
  dataset: ami,
  ...measuredMeeting,
  title: 'Design team kickoff',
  kind: 'meeting',
  location: 'Edinburgh',
  speakerCount: 4,
  audio: 'audio/ES2002a.m4a',
  clips: 'audio/passages/',
  audioNote: 'The full ES2002a headset mix is encoded as AAC. Passage clips are lossless excerpts from the original recording.',
  index: es2002a,
  laughter: laughter.events,
}];

export type Recording = typeof recordings[number];

export function recordingKey(recording: Recording) {
  return recording.dataset.id + '/' + recording.id;
}
