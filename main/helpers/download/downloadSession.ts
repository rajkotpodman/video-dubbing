/**
 * Download session ownership tracker. Stale async callbacks can only finish the session they
 * created and cannot clear a newer session started afterward; prevents stale-finally interference
 * on "cancel and immediately retry".
 */
export class DownloadSessionTracker {
  private nextId = 0;
  private activeId: number | null = null;

  begin(): number {
    const id = ++this.nextId;
    this.activeId = id;
    return id;
  }

  owns(id: number): boolean {
    return this.activeId === id;
  }

  finish(id: number): boolean {
    if (!this.owns(id)) return false;
    this.activeId = null;
    return true;
  }
}
