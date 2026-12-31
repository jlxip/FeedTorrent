import type { Page } from './draft.js';
import { execute, services } from './services.js';
export interface ImportOwner {
  kind: 'creation' | 'own';
  instance?: string;
  id: string;
}
export interface ImportTask {
  cancel: () => void;
  done: number;
  total: number;
}
const tasks = new Map<string, ImportTask>();
const taskKey = ({ kind, id, instance }: ImportOwner) => `${kind}/${id}/${instance ?? ''}`;
export const importing = (owner: ImportOwner) => tasks.get(taskKey(owner));
/** File objects remain owned by the operation across internal route changes. */
export async function importFiles(
  owner: ImportOwner,
  page: number,
  revision: number,
  files: File[],
  update: () => void,
) {
  const key = taskKey(owner);
  if (tasks.has(key)) throw Error('An import is already running');
  let cancelled = false,
    committed = false,
    id = '',
    controller: AbortController | null = null;
  const task: ImportTask = {
    done: 0,
    total: files.reduce((n, f) => n + f.size, 0),
    cancel: () => {
      cancelled = true;
      controller?.abort();
      if (id) void execute({ kind: 'import_cancel', id }).catch(() => {});
      update();
    },
  };
  tasks.set(key, task);
  update();
  try {
    const manifest = files.map((f) => ({
      path: (f.webkitRelativePath || f.name).split('/'),
      size: f.size,
    }));
    const started = await execute({ kind: 'import_start', owner, page, revision, files: manifest });
    id = started.id;
    for (let index = 0; index < files.length; index++) {
      if (cancelled) throw Error('Import cancelled');
      const base = task.done;
      controller = new AbortController();
      await services().upload(id, index, files[index], controller.signal, (done) => {
        task.done = base + done;
        update();
      });
      task.done = base + files[index].size;
      update();
    }
    if (cancelled) throw Error('Import cancelled');
    const value = await execute({ kind: 'import_commit', id });
    committed = true;
    return value;
  } finally {
    tasks.delete(key);
    if (id && !committed) void execute({ kind: 'import_cancel', id }).catch(() => {});
    update();
  }
}
/** Basecoat owns menu opening, dismissal and menu semantics. */
export function fileMenu(
  trigger: HTMLButtonElement,
  page: () => Page | undefined,
  choose: (files: File[]) => void,
) {
  const destination = () => (trigger.disabled || trigger.closest('[hidden]') ? undefined : page());
  const root = document.createElement('div');
  root.className = 'dropdown-menu file-menu';
  trigger.replaceWith(root);
  root.append(trigger);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const pop = document.createElement('div');
  pop.setAttribute('data-popover', '');
  pop.setAttribute('aria-hidden', 'true');
  const menu = document.createElement('div');
  menu.role = 'menu';
  menu.id = trigger.id + '-menu';
  trigger.setAttribute('aria-controls', menu.id);
  for (const [label, folder] of [
    ['Files…', false],
    ['Folder…', true],
  ] as const) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    input.id = trigger.id + (folder ? '-folder' : '-files');
    if (folder) input.setAttribute('webkitdirectory', '');
    // The active draft or page can change while the native picker is open.
    let target: Page | undefined;
    input.addEventListener('cancel', () => {
      target = undefined;
    });
    input.onchange = () => {
      const current = destination(),
        original = target;
      target = undefined;
      const files = Array.from(input.files || []);
      input.value = '';
      if (files.length && current && (!original || original === current)) choose(files);
    };
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'menuitem';
    button.textContent = label;
    button.onclick = () => {
      target = destination();
      if (target) input.click();
    };
    menu.append(button);
    root.append(input);
  }
  pop.append(menu);
  root.append(pop);
}
