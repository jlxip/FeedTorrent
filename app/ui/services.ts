import type { PostReadProgress, PostReadRequest } from './post-read.js';
import type { Command, Snapshot, Capabilities, Settings } from './types.js';
import type { Draft } from './draft.js';
import type { ImportOwner } from './file-imports.js';
export interface AppEvents extends EventTarget {
  onerror: ((event: Event) => void) | null;
  close: () => void;
}
export type PublishingCommand = { instance?: string } & (
  | { action: 'create_key'; password: string; confirmation: string }
  | { action: 'change_password'; old: string; password: string; confirmation: string }
  | { action: 'create_post'; title: string }
  | {
      action: 'create_from_draft';
      token: string;
      draft: Draft;
      password: string;
      confirmation: string;
    }
  | { action: 'get_post' | 'remove_post'; id: string }
  | { action: 'save_draft'; id: string; revision: number; draft: Draft }
  | { action: 'synchronize_post'; id: string; revision: number; sequence: string; discard: boolean }
  | { action: 'publish'; id: string; revision: number; password: string }
  | { action: 'retry_publication' | 'cancel_publication'; id: string; operation: number }
  | { action: 'set_active'; id: string; active: boolean }
  | { action: 'inspect_entry'; id: string; page: number; infohash: string; sha256?: string }
  | { action: 'preview'; body: string }
);
export type CreationCommand = { instance?: string } & (
  | { action: 'list' }
  | { action: 'create_draft'; profile?: boolean }
  | { action: 'get_draft'; id: string }
  | {
      action: 'save_draft';
      id: string;
      revision: number;
      post: boolean;
      copy_files: boolean;
      draft: Draft;
    }
  | { action: 'delete_draft'; id: string; revision: number; expected_result?: string }
  | { action: 'create_torrent'; id: string; revision: number }
  | { action: 'cancel'; id: string; operation: number }
  | { action: 'bind_post'; id: string; revision: number; password: string; confirmation: string }
);
export type ImageRef =
  | { kind: 'image'; context: 'torrent' | 'post_read'; id: string; path: string }
  | {
      kind: 'image';
      context: 'own';
      id: string;
      instance?: string;
      path: string;
      page: number;
      revision: number;
    };
export type ResourceRef =
  | ImageRef
  | { kind: 'post_read_file'; id: string; index: number }
  | { kind: 'torrent'; id: string }
  | { kind: 'backup'; full: boolean; token: string };
export type AppOperation =
  | { kind: 'post_read'; request: PostReadRequest; progress?: (value: PostReadProgress) => void }
  | { kind: 'source_preview'; uri: string }
  | { kind: 'snapshot' }
  | { kind: 'command'; command: Command }
  | { kind: 'publishing'; command: PublishingCommand }
  | { kind: 'creation'; command: CreationCommand }
  | {
      kind: 'import_start';
      owner: ImportOwner;
      page: number;
      revision: number;
      files: { path: string[]; size: number }[];
    }
  | { kind: 'import_commit' | 'import_cancel'; id: string }
  | { kind: 'backup_prepare'; full: boolean }
  | { kind: 'backup_import'; file: Blob; password: string }
  | { kind: 'image_load'; resource: ImageRef }
  | { kind: 'updates_query'; reconnect?: boolean }
  | { kind: 'updates_command'; command: object };
export interface AppServices {
  capabilities: Capabilities | null;
  execute: <T = any>(operation: AppOperation, signal?: AbortSignal) => Promise<T>;
  events: () => AppEvents;
  asset: (resource: ResourceRef) => Promise<string>;
  resource: (resource: ResourceRef) => Promise<Blob>;
  upload: (
    id: string,
    index: number,
    file: File,
    signal: AbortSignal,
    progress: (done: number) => void,
  ) => Promise<void>;
  storage: () => Promise<{ usage?: number; quota?: number } | null>;
}
declare global {
  interface Window {
    feedtorrentServices?: AppServices;
  }
}
export class ConfigurationConflict extends Error {
  constructor(
    message: string,
    readonly field: keyof Settings,
    readonly current: Settings,
  ) {
    super(message);
  }
}
export class SettingsConflict extends Error {
  constructor(
    message: string,
    readonly field: 'subscription' | 'name' | 'mode' | 'limit' | 'policy',
  ) {
    super(message);
  }
}
const json = async <T>(response: Response): Promise<T> => {
  const value = await response.json();
  if (!response.ok) {
    if (value.configuration_conflict)
      throw new ConfigurationConflict(value.error, value.configuration_conflict, value.settings);
    if (value.settings_conflict) throw new SettingsConflict(value.error, value.settings_conflict);
    throw Error(value.error || `Request failed (${response.status})`);
  }
  return value;
};
function resourcePath(resource: ResourceRef) {
  switch (resource.kind) {
    case 'torrent':
      return './api/torrent?' + new URLSearchParams({ id: resource.id });
    case 'backup':
      return (
        './api/publishing/backup?' +
        new URLSearchParams({ full: String(resource.full), token: resource.token })
      );
    case 'post_read_file':
      return (
        './api/post-read/' +
        encodeURIComponent(resource.id) +
        '?' +
        new URLSearchParams({ type: 'file', index: String(resource.index) })
      );
    case 'image': {
      if (resource.context === 'post_read')
        return (
          './api/post-read/' +
          encodeURIComponent(resource.id) +
          '?' +
          new URLSearchParams({ type: 'image', path: resource.path })
        );
      const params = new URLSearchParams({
        context: resource.context,
        id: resource.id,
        path: resource.path,
      });
      if (resource.context === 'own') {
        params.set('page', String(resource.page));
        params.set('revision', String(resource.revision));
        if (resource.instance) params.set('instance', resource.instance);
      }
      return './api/image?' + params;
    }
  }
}
const native: AppServices = {
  capabilities: null,
  async execute<T>(op: AppOperation, signal?: AbortSignal): Promise<T> {
    if (op.kind === 'source_preview' || (op.kind === 'post_read' && op.request.type === 'load')) {
      const token = crypto.randomUUID().replaceAll('-', '');
      const cancel = () => {
        void fetch('./api/source-preview/' + token, { method: 'DELETE', keepalive: true }).catch(
          () => {},
        );
      };
      if (signal?.aborted) throw signal.reason;
      signal?.addEventListener('abort', cancel, { once: true });
      const path = op.kind === 'source_preview' ? './api/source-preview' : './api/post-read';
      const request =
        op.kind === 'source_preview' ? { token, uri: op.uri } : { ...op.request, token };
      let polling: ReturnType<typeof setTimeout> | undefined,
        finished = false;
      const progress = op.kind === 'post_read' ? op.progress : undefined;
      const poll = async () => {
        try {
          const response = await fetch('./api/post-read/progress/' + token, {
            signal,
            cache: 'no-store',
          });
          if (response.ok) {
            const value = await response.json();
            if (!finished && value) progress?.(value);
          }
        } catch {}
        if (!finished) polling = setTimeout(poll, 250);
      };
      if (progress) polling = setTimeout(poll, 250);
      try {
        return await json<T>(
          await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal,
          }),
        );
      } finally {
        finished = true;
        clearTimeout(polling);
        signal?.removeEventListener('abort', cancel);
      }
    }
    if (op.kind === 'image_load') {
      const response = await fetch(resourcePath(op.resource), { signal, cache: 'no-store' });
      if (response.status === 409 && op.resource.context === 'torrent') return null as T;
      if (!response.ok) throw Error('Image attachment unavailable');
      return (await response.blob()) as T;
    }
    let path: string,
      init: RequestInit = { signal };
    const post = (body: unknown) => {
      init = {
        ...init,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      };
    };
    switch (op.kind) {
      case 'post_read':
        path = './api/post-read';
        post(op.request);
        break;
      case 'snapshot': {
        const snapshot = await json<Snapshot>(await fetch('./api/snapshot', init));
        native.capabilities = snapshot.capabilities;
        return snapshot as T;
      }
      case 'command':
        path = './api/commands';
        post(op.command);
        break;
      case 'publishing':
        path = './api/publishing';
        post(op.command);
        break;
      case 'creation':
        path = './api/creation';
        post(op.command);
        break;
      case 'import_start': {
        path = './api/file-imports';
        const { kind, ...manifest } = op;
        post(manifest);
        break;
      }
      case 'import_commit':
        path = './api/file-imports/' + encodeURIComponent(op.id) + '/commit';
        init.method = 'POST';
        break;
      case 'import_cancel':
        path = './api/file-imports/' + encodeURIComponent(op.id);
        init.method = 'DELETE';
        break;
      case 'backup_prepare':
        path =
          './api/publishing/backup?' +
          new URLSearchParams({ full: String(op.full), prepare: 'true' });
        break;
      case 'backup_import':
        path = './api/publishing/import';
        init = {
          ...init,
          method: 'POST',
          headers: {
            'Content-Type': op.file.type || 'application/octet-stream',
            'X-FeedTorrent-Password': Array.from(new TextEncoder().encode(op.password), (b) =>
              b.toString(16).padStart(2, '0'),
            ).join(''),
          },
          body: op.file,
        };
        break;
      case 'updates_query':
        path = './api/updates';
        init.cache = 'no-store';
        if (op.reconnect) {
          const response = await fetch(path, init);
          if (response.status !== 401) return json<T>(response);
          const root = await fetch('./', init);
          if (!root.ok) throw Error('FeedTorrent unavailable');
        }
        break;
      case 'updates_command':
        path = './api/updates';
        post(op.command);
        break;
    }
    return json<T>(await fetch(path, init));
  },
  events: () => new EventSource('./api/events'),
  asset: (resource) => Promise.resolve(resourcePath(resource)),
  resource: async (resource) => {
    const response = await fetch(resourcePath(resource));
    if (!response.ok) throw Error((await response.json()).error || 'Resource unavailable');
    return response.blob();
  },
  storage: () => Promise.resolve(null),
  upload: (id, index, file, signal, progress) =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort(),
        finish = () => signal.removeEventListener('abort', abort);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      xhr.open('PUT', `./api/file-imports/${encodeURIComponent(id)}/${index}`);
      xhr.upload.onprogress = (e) => progress(e.loaded);
      xhr.onload = () => {
        finish();
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else {
          let message = 'Upload failed';
          try {
            message = JSON.parse(xhr.responseText).error || message;
          } catch {}
          reject(Error(message));
        }
      };
      xhr.onerror = () => {
        finish();
        reject(Error('Upload disconnected'));
      };
      xhr.onabort = () => {
        finish();
        reject(Error('Import cancelled'));
      };
      xhr.send(file);
    }),
};
export const services = () => window.feedtorrentServices || native;
export const capabilities = () => services().capabilities;
export const execute = <T = any>(operation: AppOperation, signal?: AbortSignal) =>
  services().execute<T>(operation, signal);
export const events = () => services().events();
export const assetURL = (resource: ResourceRef) => services().asset(resource);
export async function download(resource: ResourceRef, name: string) {
  const url = await assetURL(resource),
    link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 1000);
}
