import { execute } from './services.js';
export type PreviewTitle = string | Promise<string | undefined>;
export class SourcePreview {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  constructor(
    private input: HTMLInputElement,
    private output: HTMLElement,
    private dialog: HTMLDialogElement,
  ) {
    input.addEventListener('input', () => this.update(400));
    dialog.addEventListener('close', () => {
      if (!dialog.open) this.stop();
    });
    dialog.addEventListener('submit', () => this.stop(), true);
    window.addEventListener('hashchange', () => this.stop());
  }
  stop() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.controller = null;
    this.output.hidden = true;
    this.output.textContent = '';
  }
  update(delay = 0, title?: PreviewTitle) {
    this.stop();
    const uri = this.input.value.trim();
    if (!uri || !this.dialog.open) return;
    if (typeof title === 'string') {
      this.output.textContent = title;
      this.output.hidden = false;
      return;
    }
    if (title) {
      void this.load(uri, title);
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.load(uri);
    }, delay);
  }
  private async load(uri: string, pending?: Promise<string | undefined>) {
    const controller = new AbortController();
    this.controller = controller;
    const current = () =>
      this.controller === controller &&
      !controller.signal.aborted &&
      this.dialog.open &&
      this.input.value.trim() === uri;
    const timer = pending ? undefined : setTimeout(() => controller.abort(), 30000);
    try {
      if (!pending)
        await execute(
          { kind: 'command', command: { type: 'inspect_source', uri } },
          controller.signal,
        );
      if (!current()) return;
      this.output.hidden = false;
      this.output.textContent = 'Loading title…';
      const title = pending
        ? await pending
        : (
            await execute<{ title: string | null }>(
              { kind: 'source_preview', uri },
              controller.signal,
            )
          ).title;
      if (current()) this.output.textContent = title || 'Title unavailable';
    } catch {
      if (this.controller === controller && this.dialog.open && this.input.value.trim() === uri) {
        this.output.hidden = false;
        this.output.textContent = 'Title unavailable';
      }
    } finally {
      clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
    }
  }
}
