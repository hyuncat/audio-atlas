import type {ClipPlayer} from './player';

// Only the active card needs a media resource. Pausing leaves its local offset intact.
export class LibraryPlayer {
  private active?: ClipPlayer;

  constructor(private beforePlay: () => void) {}

  select(player: ClipPlayer) {
    if (this.active !== player) {
      this.pause();
      this.active = player;
    }
    this.beforePlay();
  }

  pause() {
    this.active?.stop();
    this.active = undefined;
  }
}
