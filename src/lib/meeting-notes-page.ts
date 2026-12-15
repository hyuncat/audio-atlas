import {alignedTranscript, type WordTracks} from './aligned-transcript';
import {ClipCards, type Measurements, type AlignedMetrics} from './clip-card';
import {CatalogText} from './catalog-text';
import {clock, defaultMeetingQuery, initialQuery, laughterAnnotation} from './search';
import {MeetingNoteFilters} from './meeting-note-filters';
import {MeetingNotePlayer} from './meeting-note-player';
import {staticLibrary, mediaUrl} from './library-assets';

export interface Entry {
  id: string;
  section: string;
  speaker: string | null;
  context?: string;
  origin?: string;
  topic?: string;
  annotatedTopic?: string;
  metrics?: Measurements;
  aligned?: AlignedMetrics[];
  tier?: number;
  start_ms: number | null;
  end_ms: number | null;
  body: string;
}
export interface Meeting {
  timedWords?: WordTracks;
  speechIntervals?: [number, number][];
  id: string;
  recorded_date: string | null;
  start_time: string | null;
  speakers: number;
  duration_ms: number;
  media: string;
}
export interface Group extends Meeting { count: number; excerpts: Entry[] }
const sections: Record<string,string> = {overlap:'Overlapping speech',laughter:'Laughter',window:'Audio window',conversation:'Conversation',meeting:'Whole meeting',abstract:'Summary', actions:'Action items', decisions:'Decisions', problems:'Open questions'};

class MeetingNotesPage {
  private readonly root = document.querySelector<HTMLElement>('.notebook')!;
  private readonly base = new URL(this.root.dataset.base!, location.origin);
  private readonly params = new URLSearchParams(location.search);
  private readonly query = initialQuery(this.params, defaultMeetingQuery).trim().slice(0, 300);
  private readonly date = this.params.get('date') ?? '';
  private terms: string[] = [];
  private filters!: MeetingNoteFilters;
  private readonly status = document.getElementById('notes-status')!;
  private readonly results = document.getElementById('note-results')!;
  private player?: MeetingNotePlayer;
  private readonly cards = new ClipCards(() => this.player?.pause());

  private static element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = className;
    return el;
  }

  private url(id?: string, entry?: string) {
    const url = new URL(id ? 'meeting/view/' : 'meeting/', this.base);
    if (id) url.searchParams.set('id', id);
    if (this.query) url.searchParams.set('q', this.query);
    if (this.date) url.searchParams.set('date', this.date);
    this.filters.copyTo(url.searchParams);
    if (entry) url.searchParams.set('entry', entry);
    if (!url.search) url.searchParams.set('q','');
    return url;
  }

  async open() {
    window.addEventListener('pagehide', () => this.cards.pause());
    const single = this.root.dataset.scope === 'single';
    const id = single ? this.params.get('id') : null;
    document.querySelector<HTMLInputElement>('#query')!.value = this.query;
    const date = document.querySelector<HTMLInputElement>('#meeting-date')!;
    date.value = this.date;
    try {
      this.filters = new MeetingNoteFilters(this.params, this.query);
    } catch (error) {
      // Keep the form available so an invalid bookmark or ambiguous query can be corrected.
      this.filters = new MeetingNoteFilters(new URLSearchParams(), '');
      this.status.textContent = (error as Error).message;
      return;
    }
    this.terms = CatalogText.terms(this.filters.plan.topic || this.filters.text);
    if (single) {
      document.querySelector<HTMLAnchorElement>('#all-notes')!.href = this.url().href;
      if (!id) {
        this.status.textContent = 'Choose a meeting from All Meeting Notes.';
        return;
      }
      document.querySelector<HTMLInputElement>('#meeting-id')!.value = id;
    }
    try {
      if (staticLibrary) {
        const {StaticMeetingIndex} = await import('./static-meetings');
        const index = await StaticMeetingIndex.load(this.base, this.filters);
        this.filters.show(index.cutoff);
        if (!id) return this.collection(index.groups(this.date));
        const detail = index.detail(id);
        if (detail) return this.detail(detail.meeting, detail.entries, detail.hits);
        this.status.textContent = 'This meeting is unavailable in the active catalog.';
        return;
      }
      const endpoint = new URL('library-assets/meeting-notes', this.base);
      if (id) endpoint.searchParams.set('id', id);
      if (this.date && !single) endpoint.searchParams.set('date', this.date);
      this.filters.request(endpoint.searchParams);
      const response = await fetch(endpoint);
      if (response.status === 404 && id) {
        this.status.textContent = 'This meeting is unavailable in the active catalog.';
        return;
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      this.filters.show(data.cutoff);
      if (id) this.detail(data.meeting, data.entries, data.hits);
      else this.collection(data.meetings);
    } catch {
      this.status.textContent = staticLibrary ? 'Could not open meeting notes. Reload to try again.'
        : 'Could not open meeting notes. Check the local catalog and annotations.zip in the AMI folder or its parent.';
    }
  }

  private static date(value: string | null) {
    if (!value) return 'Date unavailable';
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(undefined, {dateStyle:'long'}).format(new Date(year, month - 1, day));
  }

  private entry(note: Entry, meeting: Meeting, linkToMeeting = false) {
    const el = MeetingNotesPage.element;
    const text = note.section === 'laughter' ? laughterAnnotation : note.body;
    if (note.start_ms !== null && note.end_ms !== null) {
      const transcript = meeting.timedWords && ['excerpt','clause','transcript','overlap','window'].includes(note.section)
        ? alignedTranscript(meeting.timedWords, note.start_ms, note.end_ms) : undefined;
      const voices = transcript?.voices.some(v => v.during) ? transcript.voices : note.section === 'overlap' ? note.body.split('\n').map(line => {
        const [speaker, ...rest] = line.split(' · ');
        return {speaker, during:rest.join(' · '), before:'', after:''};
      }) : undefined;
      return this.cards.row({
        start:note.start_ms, end:note.end_ms, datasetName:'AMI Meeting Corpus', recordingId:meeting.id,
        source:mediaUrl(this.base, meeting.media, true),
        topic:note.topic ?? note.annotatedTopic, text:voices ? undefined : text, voices,
        terms:this.terms, meeting:linkToMeeting ? this.url(meeting.id, note.id) : undefined,
        metrics:note.metrics ?? {}, aligned:note.aligned, speechIntervals:meeting.speechIntervals,
      });
    }
    const row = el('li');
    const label = el('span', '', 'entry-label');
    const name = sections[note.section] ?? note.section;
    if (linkToMeeting && this.filters.active) {
      const link = el('a', name);
      link.href = this.url(meeting.id, note.id).href;
      label.append(link);
    } else label.textContent = name;
    row.append(label);
    const body = el('span', '', 'note-body');
    CatalogText.appendHighlighted(body, text, this.terms);
    row.append(body);
    return row;
  }

  private collection(groups: Group[]) {
    const el = MeetingNotesPage.element;
    this.status.textContent = groups.length ? groups.length + (groups.length === 1 ? ' meeting' : ' meetings') :
      this.filters.active || this.date ? 'No matching meeting notes.' : 'No meeting notes in the active catalog.';
    let lastDate: string | null | undefined;
    for (const group of groups) {
      if (group.recorded_date !== lastDate) {
        this.results.append(el('h3', MeetingNotesPage.date(group.recorded_date), 'note-date'));
        lastDate = group.recorded_date;
      }
      const card = el('article', '', 'note-card');
      const head = el('header');
      head.append(el('h3', 'AMI meeting ' + group.id), el('small',
        (group.start_time ?? 'Start time unavailable') + ' · ' + clock(group.duration_ms)));
      const excerpts = el('ul', '', 'note-entries');
      excerpts.append(...group.excerpts.map(n => this.entry(n, group, true)));
      const footer = el('footer');
      const open = el('a', 'Open full meeting', 'open-meeting');
      open.href = this.url(group.id).href;
      open.setAttribute('aria-label', 'Open full meeting ' + group.id);
      footer.append(open);
      if (this.filters.active) footer.append(group.count + (group.count === 1 ? ' match' : ' matches'));
      card.append(head, excerpts, footer);
      this.results.append(card);
    }
  }

  private detail(meeting: Meeting, entries: Entry[], matches: Entry[]) {
    const el = MeetingNotesPage.element;
    const title = 'AMI meeting ' + meeting.id;
    document.title = title + ' · Meeting Notes';
    document.getElementById('notes-title')!.textContent = title;
    document.getElementById('meeting-meta')!.textContent = [MeetingNotesPage.date(meeting.recorded_date),
      meeting.start_time ?? 'Start time unavailable', meeting.speakers + ' speakers'].join(' · ');
    document.getElementById('full-meeting')!.hidden = false;
    document.getElementById('full-note')!.hidden = false;
    const times = matches.flatMap(n => n.start_ms === null || n.end_ms === null ? [] :
      [{start:n.start_ms, end:n.end_ms, voices:[]}]);
    const targetId = this.params.get('entry');
    const target = matches.find(n => n.id === targetId) ?? entries.find(n => n.id === targetId);
    const at = this.params.has('at') ? Number(this.params.get('at')) : NaN;
    const end = Number(this.params.get('end'));
    if (Number.isFinite(at) && at >= 0 && end > at && end <= meeting.duration_ms &&
        !times.some(match => match.start === at && match.end === end)) {
      times.push({start:at, end, voices:[]});
    }
    let initial = Number.isFinite(at) ? at : times[0]?.start ?? 0;
    if (target) initial = target.start_ms ?? 0;
    this.player = new MeetingNotePlayer(this.base, meeting.media, meeting.duration_ms, times, initial, () => this.cards.pause());
    this.status.textContent = this.filters.active ?
      (matches.length ? matches.length + (matches.length === 1 ? ' matching entry' : ' matching entries') : 'No matching entries in this meeting.') : '';
    if (matches.length) this.matchList(meeting, matches, target?.id);

    const summaries = document.getElementById('summary-sections')!;
    const groups = new Map<string, HTMLUListElement>();
    const transcript = entries.filter(n => n.section === 'transcript');
    for (const n of entries) {
      if (n.section === 'transcript') continue;
      let list = groups.get(n.section);
      if (!list) {
        list = el('ul', '', 'note-summary');
        groups.set(n.section, list);
        summaries.append(el('h3', sections[n.section] ?? n.section), list);
      }
      const row = this.entry(n, meeting);
      row.querySelector('.entry-label')?.remove();
      row.id = 'note-' + n.id;
      list.append(row);
    }
    const details = document.querySelector<HTMLDetailsElement>('#full-transcript')!;
    const list = document.getElementById('transcript-entries')!;
    const renderTranscript = () => {
      if (!details.open || list.childElementCount) return;
      for (const n of transcript) {
        const row = this.entry(n, meeting);
        row.id = 'note-' + n.id;
        list.append(row);
      }
    };
    details.hidden = !transcript.length;
    details.querySelector('summary')!.textContent = 'Full transcript (' + transcript.length + ' excerpts)';
    details.ontoggle = renderTranscript;
    document.getElementById('note-source')!.hidden = !groups.size;
    if (!groups.size) summaries.append(el('p', transcript.length ? 'This meeting has a transcript only.' : 'No annotations available.'));
    if (target) {
      let row = document.getElementById('hit-' + target.id);
      if (!row) {
        if (target.origin || target.section === 'transcript') { details.open = true; renderTranscript(); }
        row = document.getElementById('note-' + (target.origin ?? target.id));
      }
      row?.classList.add('note-target');
      row?.scrollIntoView({block:'center'});
    }
  }

  private matchList(meeting: Meeting, matches: Entry[], target?: string) {
    const el = MeetingNotesPage.element;
    const section = el('section', '', 'within-matches');
    const list = el('ol', '', 'note-entries');
    const pager = el('nav', '', 'note-pager');
    pager.setAttribute('aria-label', 'Matching excerpt pages');
    const previous = el('button', 'Previous'), next = el('button', 'Next'), range = el('span');
    const size = 10;
    let offset = size * Math.floor(Math.max(0,matches.findIndex(n => n.id === target)) / size);
    const render = () => {
      this.cards.pause();
      list.replaceChildren(...matches.slice(offset, offset + size).map(n => {
        const row = this.entry(n, meeting);
        row.id = 'hit-' + n.id;
        return row;
      }));
      previous.disabled = offset === 0;
      next.disabled = offset + size >= matches.length;
      range.textContent = (offset + 1) + '–' + Math.min(offset + size, matches.length) + ' of ' + matches.length;
    };
    previous.onclick = () => { offset -= size; render(); };
    next.onclick = () => { offset += size; render(); };
    pager.append(previous, range, next);
    pager.hidden = matches.length <= size;
    section.append(el('h2', 'Matching entries'), list, pager);
    this.results.append(section);
    render();
  }
}

void new MeetingNotesPage().open();
