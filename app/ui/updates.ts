import { execute, capabilities } from './services.js';
type Offer = { id: string; version: string; target: string; size: number };
type Completed = { operation: string; version: string; status: string; recovery: string };
type View = {
  current: string;
  instance: string;
  supported: boolean;
  phase: string;
  offer: Offer | null;
  last_check: number | null;
  next_check: number;
  error: string;
  check_error: string;
  operation: string | null;
  done: number;
  total: number;
  recovery: string;
  completed: Completed | null;
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const active = (v: View) => !['idle', 'checking'].includes(v.phase);
async function call(command: object) {
  return execute({ kind: 'updates_command', command });
}
export class UpdatesUI {
  private view: View | null = null;
  private error = '';
  private starting = false;
  private unconfirmed = false;
  private poll: Promise<void> | null = null;
  private frozen = new Map<HTMLElement, boolean>();
  constructor(private flush: () => Promise<void>) {
    $('application-update-check').onclick = () =>
      void call({ action: 'check' }).catch((e) => {
        this.error = String(e);
        this.draw();
      });
    $('application-update-install').onclick = () => void this.install();
    $('application-update-cancel').onclick = () =>
      void call({ action: 'cancel', operation: this.view?.operation }).catch((e) => {
        this.error = String(e);
        this.draw();
      });
    if (capabilities()?.application_update)
      void execute<View>({ kind: 'updates_query' })
        .then((view) => this.receive(view))
        .catch(() => {});
  }
  receive(value: View) {
    if (this.unconfirmed) return;
    this.view = value;
    if (value.phase === 'restarting' || value.phase === 'preparing') this.freeze();
    if (active(value) && value.operation && !this.poll) {
      // Reconnect to this operation and program version, never merely a
      // listener that happened to claim the old HTTP port.
      this.poll = this.reconnect(value);
    }
    if (value.phase === 'idle' && !this.starting && !this.poll) this.thaw();
    this.draw();
  }
  private freeze() {
    for (const e of document.querySelectorAll<HTMLElement>(
      'body > header, .workspace > aside, .workspace > main > :not(#application-update), body > footer, dialog',
    )) {
      if (!this.frozen.has(e)) this.frozen.set(e, e.inert);
      e.inert = true;
    }
  }
  private thaw() {
    for (const [e, value] of this.frozen) e.inert = value;
    this.frozen.clear();
  }
  private async install() {
    const offer = this.view?.offer;
    if (!offer || this.starting || this.poll || this.unconfirmed) return;
    this.starting = true;
    this.error = '';
    this.freeze();
    this.draw();
    try {
      await this.flush();
      // Keep in-memory drafts until every save and the install request succeed.
      const accepted = await call({ action: 'install', offer: offer.id });
      if (this.view && !this.poll)
        this.poll = this.reconnect({
          ...this.view,
          operation: accepted.operation,
          recovery: accepted.recovery || '',
          offer,
        });
      for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]'))
        dialog.close();
    } catch (e) {
      this.error = String(e);
      this.thaw();
    } finally {
      this.starting = false;
      this.draw();
    }
  }
  private async reconnect(previous: View) {
    let deadline = Infinity,
      recovery = previous.recovery,
      detail = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const next = await execute<View>(
          { kind: 'updates_query', reconnect: true },
          AbortSignal.timeout(3000),
        );
        if (next.instance === previous.instance) {
          if (next.operation === previous.operation && next.recovery) recovery = next.recovery;
          this.receive(next);
          if (!active(next) && next.operation === previous.operation) {
            this.poll = null;
            this.thaw();
            this.draw();
            return;
          }
          // A transient disconnect during a long publication must not start
          // the restart timeout while the same operation is still progressing.
          if (next.phase !== 'restarting' && next.operation === previous.operation) {
            deadline = Infinity;
            detail = '';
          } else if (deadline === Infinity) deadline = Date.now() + 90000;
          continue;
        }
        if (next.completed?.operation !== previous.operation) {
          if (deadline === Infinity) deadline = Date.now() + 90000;
          detail = 'A different FeedTorrent instance answered on this port.';
          continue;
        }
        if (deadline === Infinity) deadline = Date.now() + 90000;
        if (
          next.completed.version.replace(/^v/, '') === previous.offer?.version.replace(/^v/, '') &&
          next.current.replace(/^v/, '') === previous.offer?.version.replace(/^v/, '') &&
          next.completed.status === 'installed'
        ) {
          location.reload();
          return;
        }
        detail = 'FeedTorrent could not confirm the requested version.';
        if (next.completed.status === 'recovered') {
          this.view = next;
          this.error = 'The update failed. FeedTorrent restored the previous executable.';
          this.poll = null;
          this.thaw();
          this.draw();
          return;
        }
      } catch {
        if (deadline === Infinity) deadline = Date.now() + 90000;
      }
    }
    // Never submit an old offer or draft to an unconfirmed listener.
    this.unconfirmed = true;
    this.poll = null;
    this.freeze();
    this.error = detail || 'FeedTorrent did not reconnect. Restart it manually.';
    if (recovery)
      this.error +=
        ' Previous executable: ' + recovery + '. Check profile compatibility before using it.';
    this.draw();
  }
  private draw() {
    const v = this.view;
    if (!v) return;
    if (this.unconfirmed) {
      $('application-update').hidden = false;
      $('application-update-title').textContent = 'Update not confirmed';
      for (const id of ['status', 'progress', 'install', 'cancel'])
        $('application-update-' + id).hidden = true;
      $('application-update-error').textContent = this.error;
      $('application-update-error').hidden = false;
      return;
    }
    const busy = active(v) || this.starting;
    $('application-version-current').textContent = `FeedTorrent ${v.current}`;
    const checked = v.last_check
      ? `Last checked ${new Date(v.last_check * 1000).toLocaleString()}.`
      : 'No successful update check yet.';
    let status = !v.supported
      ? 'Automatic installation is unavailable on this platform.'
      : v.phase === 'checking'
        ? 'Checking for updates…'
        : v.check_error || v.error || this.error
          ? this.error || v.error || v.check_error
          : v.offer
            ? `${v.offer.version} is available. ${checked}`
            : v.last_check
              ? `Up to date. ${checked}`
              : checked;
    if (v.next_check > Date.now() / 1000)
      status += ` Retry after ${new Date(v.next_check * 1000).toLocaleString()}.`;
    $('application-version-status').textContent = status;
    $<HTMLButtonElement>('application-update-check').disabled =
      busy || v.phase === 'checking' || !v.supported || v.next_check > Date.now() / 1000;
    $('application-update').hidden = !v.offer && !busy && !this.error && !v.error;
    $('application-update-title').textContent = this.starting
      ? 'Saving drafts…'
      : busy
        ? 'Updating FeedTorrent'
        : v.offer
          ? `FeedTorrent ${v.offer.version} is available`
          : 'Application update';
    const labels: Record<string, string> = {
      downloading: 'Downloading the release package…',
      verifying: 'Verifying the package and its checksum…',
      probing: 'Testing the new program with temporary data…',
      waiting:
        'Waiting for publications, imports and backup downloads to finish. Transfers continue until restart.',
      preparing: 'Preparing the previous executable for recovery…',
      restarting: 'Restarting FeedTorrent…',
    };
    $('application-update-status').textContent = labels[v.phase] || '';
    $('application-update-status').hidden = !labels[v.phase];
    $('application-update-error').textContent = this.error || v.error;
    $('application-update-error').hidden = !(this.error || v.error);
    const progress = $<HTMLProgressElement>('application-update-progress');
    progress.hidden = v.phase !== 'downloading';
    if (v.total) progress.value = (100 * v.done) / v.total;
    else progress.removeAttribute('value');
    const install = $<HTMLButtonElement>('application-update-install');
    install.hidden = busy || !v.offer;
    install.disabled = this.starting || v.phase === 'checking';
    $('application-update-cancel').hidden =
      !busy || this.starting || ['preparing', 'restarting'].includes(v.phase);
  }
}
