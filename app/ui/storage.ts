import { size } from './reader.js';
import type { Command, Settings, Snapshot } from './types.js';

interface Orphan {
  id: string;
  name: string;
  size: number;
  path: string;
  status: string;
  can_recover: boolean;
  can_delete: boolean;
  can_open: boolean;
}
interface Inventory {
  orphans: Orphan[];
  locations: string[];
  unavailable: string[];
  pending_move: boolean;
}
interface MovePlan {
  revision: string;
  count: number;
  bytes: number;
  cross_volume: boolean;
  conflicts: string[];
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function choice(id: string) {
  const dialog = $<HTMLDialogElement>(id);
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise<string>((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }),
  );
}

function button(label: string, run: () => void, enabled: boolean, variant = 'outline') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn';
  if (variant !== 'default') b.dataset.variant = variant;
  b.dataset.size = 'sm';
  b.textContent = label;
  b.disabled = !enabled;
  b.onclick = run;
  return b;
}

export class StorageUI {
  private folder = $<HTMLInputElement>('download-dir');
  private dialog = $<HTMLDialogElement>('storage-dialog');
  private selectAll = $<HTMLInputElement>('storage-select');
  private selected = new Set<Orphan>();
  private available = false;
  private loading = false;
  private busy = false;
  private changing = false;
  private moving = false;
  private rows: Orphan[] = [];

  constructor(
    private send: (c: Command) => Promise<unknown>,
    private sync: () => Promise<void>,
    private refreshAfterWrite: () => Promise<void>,
    review: () => void,
  ) {
    $('storage-review').onclick = review;
    $('storage-open').onclick = () => {
      this.dialog.showModal();
      if (!this.busy) void this.refresh();
    };
    $('storage-refresh').onclick = () => void this.refresh();
    this.dialog.addEventListener('close', () => {
      if (this.dialog.open) return;
      this.selected.clear();
      this.rows = [];
      $('storage-list').replaceChildren();
      $<HTMLInputElement>('storage-metadata').value = '';
    });
    this.selectAll.onchange = () => {
      this.selected.clear();
      if (this.selectAll.checked)
        for (const row of this.rows) if (row.can_recover) this.selected.add(row);
      for (const box of $('storage-list').querySelectorAll<HTMLInputElement>('input:enabled'))
        box.checked = this.selectAll.checked;
      this.selection();
    };
    $('storage-recover').onclick = () => void this.recover([...this.selected]);
  }

  render(state: Snapshot | null, connected: boolean) {
    const available = !!(state?.capabilities?.download_directory && state.ready && connected);
    const progress = state?.storage_progress || (this.moving ? 'Moving torrents…' : '');
    if ($('storage-progress').textContent !== progress)
      $('storage-progress').textContent = progress;
    if (available !== this.available) {
      this.available = available;
      this.controls();
    }
  }

  private controls() {
    const disabled = !this.available || this.changing;
    $<HTMLButtonElement>('storage-open').disabled = disabled;
    $<HTMLButtonElement>('storage-review').disabled = disabled || this.busy;
    $<HTMLFieldSetElement>('storage-controls').disabled = disabled || this.loading || this.busy;
    this.folder.disabled = this.changing || this.busy;
  }

  async configure(
    requestedPath: string,
    settingsForMove: () => { settings: Settings; expected?: Settings },
  ): Promise<boolean> {
    if (requestedPath !== this.folder.value) return false;
    this.changing = true;
    this.controls();
    try {
      await this.sync();
      const path = settingsForMove().settings.download_dir;
      const plan = (await this.send({ type: 'storage_plan', path })) as MovePlan;
      let move = false;
      if (plan.count || plan.conflicts.length) {
        $('storage-move-summary').textContent =
          `${plan.count} torrent${plan.count === 1 ? '' : 's'} · ${size(plan.bytes)}. ` +
          'New torrents will use this folder either way.';
        $('storage-move-path').textContent = path;
        $('storage-copy').hidden = !plan.cross_volume;
        $('storage-conflicts').textContent = plan.conflicts.join('\n');
        $<HTMLButtonElement>('storage-move').disabled = !!plan.conflicts.length;
        const answer = await choice('storage-move-dialog');
        if (answer !== 'move' && answer !== 'keep') return false;
        move = answer === 'move';
        // The confirmation may have been open while another tab saved settings.
        await this.sync();
      }
      const { settings, expected } = settingsForMove();
      if (settings.download_dir !== path) {
        this.folder.value = settings.download_dir;
        throw Error('The download folder changed. Review the move again.');
      }
      this.moving = move;
      if (move) $('storage-progress').textContent = 'Moving torrents…';
      await this.send({
        type: 'configure',
        settings,
        expected,
        move_existing: move,
        move_revision: move ? plan.revision : undefined,
      });
      await this.refreshAfterWrite();
      return true;
    } catch (error) {
      this.folder.setAttribute('aria-invalid', 'true');
      throw error;
    } finally {
      this.moving = this.changing = false;
      $('storage-progress').textContent = '';
      this.controls();
      void this.refresh();
    }
  }

  async refresh(status = '', errors: string[] = []) {
    if (!this.available || this.loading) return;
    this.loading = true;
    this.controls();
    $('storage-status').textContent = 'Checking folders…';
    $('storage-error').textContent = '';
    try {
      const data = (await this.send({ type: 'storage_list' })) as Inventory;
      this.rows = data.orphans;
      $('storage-review').hidden = !data.pending_move && data.locations.length <= 1;
      $('storage-pending').hidden = !data.pending_move;
      const unavailable = data.unavailable.map((path) => 'Unavailable · ' + path);
      $('storage-unavailable').textContent = unavailable.join('\n');
      errors.push(...unavailable);
      $('storage-locations')
        .querySelector('ul')!
        .replaceChildren(
          ...data.locations.map((path) => {
            const li = document.createElement('li');
            li.textContent = path;
            return li;
          }),
        );
    } catch (e) {
      this.rows = [];
      $('storage-unavailable').textContent = String(e);
      errors.push(String(e));
    } finally {
      this.loading = false;
      this.controls();
      $('storage-count').textContent = this.rows.length ? `(${this.rows.length})` : '';
      if (this.dialog.open) {
        this.selected.clear();
        this.selection();
        $('storage-list').replaceChildren(...this.rows.map((row) => this.row(row)));
        $('storage-status').textContent =
          status || (this.rows.length || errors.length ? '' : 'No orphaned torrents.');
        $('storage-error').textContent = errors.join('\n');
      } else this.rows = [];
    }
  }

  private selection() {
    const count = this.rows.filter((row) => row.can_recover).length;
    this.selectAll.disabled = !count;
    this.selectAll.checked = count > 0 && this.selected.size === count;
    this.selectAll.indeterminate = this.selected.size > 0 && !this.selectAll.checked;
    $<HTMLButtonElement>('storage-recover').disabled = !this.selected.size;
  }

  private row(row: Orphan) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'label';
    const checkbox = document.createElement('input');
    checkbox.className = 'input';
    checkbox.type = 'checkbox';
    checkbox.disabled = !row.can_recover;
    checkbox.onchange = () => {
      if (checkbox.checked) this.selected.add(row);
      else this.selected.delete(row);
      this.selection();
    };
    label.append(checkbox, row.name || row.id);
    const heading = document.createElement('div');
    heading.className = 'own-actions';
    const status = document.createElement('span');
    status.className = 'muted';
    status.textContent = `${row.status} · ${size(row.size)}`;
    heading.append(label, status);
    const location = document.createElement('p');
    location.className = 'muted';
    // The full path already ends with the infohash. Keep it selectable in one piece.
    if (row.path.endsWith(row.id)) {
      const hash = document.createElement('code');
      hash.textContent = row.id;
      location.append(row.path.slice(0, -row.id.length), document.createElement('wbr'), hash);
    } else {
      location.textContent = `${row.path} · ${row.id}`;
    }
    li.append(heading, location);
    const actions = document.createElement('div');
    actions.className = 'own-actions';
    actions.append(
      button('Open folder', () => void this.open(row), row.can_open),
      button('Delete', () => void this.remove(row), row.can_delete, 'destructive'),
      button(
        'Recover',
        () => {
          if (row.status !== 'Missing metadata') return void this.recover([row]);
          const input = $<HTMLInputElement>('storage-metadata');
          input.value = '';
          input.onchange = () => {
            const file = input.files?.[0];
            if (file) void this.recover([row], file);
          };
          input.click();
        },
        row.can_recover,
        'default',
      ),
    );
    li.append(actions);
    return li;
  }

  private async open(row: Orphan) {
    $('storage-error').textContent = '';
    try {
      await this.send({ type: 'storage_open', id: row.id });
    } catch (error) {
      $('storage-error').textContent = String(error);
    }
  }

  private async remove(row: Orphan) {
    $('storage-delete-summary').textContent = `${row.name || row.id} · ${size(row.size)}`;
    $('storage-delete-path').textContent = row.path;
    if ((await choice('storage-delete-dialog')) !== 'delete') return;
    await this.perform(async () => {
      await this.send({ type: 'storage_delete', id: row.id });
      return 'Downloaded files deleted.';
    });
  }

  private async recover(rows: Orphan[], file?: File) {
    await this.perform(async (errors) => {
      if (file && file.size > 8 * 1024 * 1024) throw Error('Torrent metadata exceeds 8 MiB');
      const data = file ? Array.from(new Uint8Array(await file.arrayBuffer())) : undefined;
      let recovered = 0,
        missing = 0;
      for (const [index, row] of rows.entries()) {
        if (row.status === 'Missing metadata' && !data) {
          missing++;
          continue;
        }
        $('storage-status').textContent = `Recovering ${index + 1} of ${rows.length}…`;
        try {
          await this.send({ type: 'storage_recover', id: row.id, data });
          recovered++;
        } catch (error) {
          errors.push(`${row.name || row.id} · ${error}`);
        }
      }
      return (
        `Recovered ${recovered} of ${rows.length}.` +
        (missing
          ? ` Missing metadata (${missing}). Choose Recover on each one to select its original .torrent.`
          : '')
      );
    });
  }

  private async perform(run: (errors: string[]) => Promise<string>) {
    if (this.busy) return;
    this.busy = true;
    this.controls();
    const errors: string[] = [];
    let status = '';
    try {
      status = await run(errors);
      await this.refreshAfterWrite();
    } catch (error) {
      errors.push(String(error));
    } finally {
      await this.refresh(status, errors);
      this.busy = false;
      this.controls();
    }
  }
}
