import { capabilities, services, ConfigurationConflict } from './services.js';
import { StorageUI } from './storage.js';
import type { Command, Settings, Snapshot } from './types.js';
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)!;

interface SettingsHost {
  accepted(): { settings: Settings; automatic: boolean } | null;
  send(command: Command): Promise<unknown>;
  command(command: Command): Promise<unknown>;
  sync(): Promise<void>;
  confirmSettings(): Promise<boolean>;
  refreshAfterWrite(): Promise<void>;
  notice(message: string): void;
}

interface Submission {
  reason: 'edit' | 'retryGateway' | 'reviewMove';
  version: number;
  form: Settings;
  imageVersion: number;
  automatic: boolean;
}

function same(a: unknown, b: unknown) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    const left = Array.isArray(a) ? a : [];
    const right = Array.isArray(b) ? b : [];
    return left.length === right.length && left.every((item, i) => item === right[i]);
  }
  return false;
}
// After a lost reply only adopt submitted values present in a fresh read.
// The rest of the form still belongs to the original editing session.
function confirmedForm(saved: Settings, attempted: Settings, current: Settings): Settings {
  function confirm<T extends object>(before: T, sent: T, latest: T) {
    const next = { ...before };
    for (const key in { ...before, ...sent })
      if (same(latest[key], sent[key])) next[key] = sent[key];
    return next;
  }
  const { dht_gateway: gateway, ...fields } = saved;
  const { dht_gateway: submitted, ...edits } = attempted;
  return {
    ...confirm(fields, edits, current),
    dht_gateway: confirm(gateway, submitted, current.dht_gateway),
  };
}
function settingsChanges(current: Settings, saved: Settings, form: Settings, conditional: boolean) {
  // Each save only owns fields edited here. Other tabs can change the rest while this dialog is open.
  const { dht_gateway: gateway, ...fields } = current;
  const { dht_gateway: savedGateway, ...savedFields } = saved;
  const { dht_gateway: formGateway, ...formFields } = form;
  let changed = false;
  function apply<T extends object>(latest: T, before: T, edited: T) {
    const next = { ...latest },
      expected = { ...latest };
    for (const key in { ...before, ...edited }) {
      if (same(edited[key], before[key])) continue;
      expected[key] = before[key];
      next[key] = edited[key];
      changed = true;
    }
    return { next, expected };
  }
  const main = apply(fields, savedFields, formFields);
  const server = apply(gateway, savedGateway, formGateway);
  return {
    changed,
    settings: { ...main.next, dht_gateway: server.next },
    expected: conditional ? { ...main.expected, dht_gateway: server.expected } : undefined,
  };
}

function validTracker(value: string, local: boolean) {
  try {
    const u = new URL(value);
    return (
      value.length <= 2048 &&
      (u.protocol === 'wss:' ||
        (local &&
          u.protocol === 'ws:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) &&
      !!u.hostname &&
      !u.username &&
      !u.password &&
      !u.hash &&
      !/\s/.test(value)
    );
  } catch {
    return false;
  }
}
function validStun(stun: string) {
  if (!stun) return true;

  try {
    const u = new URL('http://' + stun);
    return (
      stun.length <= 253 &&
      !!u.hostname &&
      !!stun.match(/:\d+$/) &&
      Number(stun.match(/:(\d+)$/)![1]) > 0 &&
      !u.username &&
      !u.password &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash &&
      !stun.includes('/') &&
      !/\s/.test(stun)
    );
  } catch {
    return false;
  }
}
function validListen(listen: string) {
  // URL checks IP syntax; the backend also validates the exact SocketAddr.

  try {
    const u = new URL('http://' + listen),
      m = listen.match(/:(\d+)$/);
    const host = u.hostname;
    const ip =
      host.startsWith('[') ||
      (/^\d+\.\d+\.\d+\.\d+$/.test(host) && host === listen.slice(0, listen.lastIndexOf(':')));
    return (
      ip &&
      !!m &&
      Number(m[1]) > 0 &&
      Number(m[1]) <= 65535 &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password &&
      !/\s/.test(listen)
    );
  } catch {
    return false;
  }
}

function settingsStatus(value: string) {
  $('#settings-save-status').textContent = value;
  $('#settings-save-status').hidden = !value;
}

function readForm(): Settings | null {
  const folder = $<HTMLInputElement>('#download-dir');
  const port = $<HTMLInputElement>('#peer-port');
  const trackerField = $<HTMLTextAreaElement>('#webtorrent-trackers');
  const stunField = $<HTMLInputElement>('#webtorrent-stun-server');
  const trackers = [
    ...new Set(
      trackerField.value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const stun = stunField.value.trim();

  const local = !!capabilities()?.gateway_client;
  const trackersValid =
    trackers.length <= 32 && trackers.every((value) => validTracker(value, local));
  const stunValid = validStun(stun);
  trackerField.setAttribute('aria-invalid', String(!trackersValid));
  stunField.setAttribute('aria-invalid', String(!stunValid));
  $('#webtorrent-trackers-error').textContent = trackersValid
    ? ''
    : 'Enter up to 32 valid wss:// tracker URLs, one per line.';
  $('#webtorrent-stun-server-error').textContent = stunValid
    ? ''
    : 'Enter a STUN server as host:port, or leave empty.';
  if (!trackersValid || !stunValid) return null;
  const folderInvalid = !folder.value.trim();
  const portInvalid = !port.value || !port.validity.valid;
  folder.setAttribute('aria-invalid', String(folderInvalid));
  port.setAttribute('aria-invalid', String(portInvalid));
  if (folderInvalid || portInvalid) {
    $('#settings-error').textContent = !folder.value.trim()
      ? 'Torrent folder cannot be empty.'
      : 'Enter a listening port between 0 and 65535.';
    return null;
  }
  const gatewayListen = $<HTMLInputElement>('#dht-gateway-listen');
  const listen = gatewayListen.value.trim();

  const gatewayValid = validListen(listen);
  gatewayListen.setAttribute('aria-invalid', String(!gatewayValid));
  $('#dht-gateway-listen-error').textContent = gatewayValid
    ? ''
    : 'Enter an IP address and port between 1 and 65535.';
  if (!gatewayValid) return null;
  const bridgeMode = $<HTMLSelectElement>('#dht-bridge').value;
  return {
    ...(capabilities()?.gateway_server &&
    (bridgeMode === 'read_only' || bridgeMode === 'read_write')
      ? { dht_bridge: bridgeMode }
      : {}),
    ...(capabilities()?.gateway_client
      ? {
          browser_dht_mode:
            $<HTMLSelectElement>('#browser-dht-mode').value === 'manual' ? 'manual' : 'automatic',
          browser_gateways: $<HTMLTextAreaElement>('#browser-gateways')
            .value.split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    dht_gateway: {
      enabled: $<HTMLInputElement>('#dht-gateway-enabled').checked,
      listen,
      allow_publish: $<HTMLInputElement>('#dht-gateway-publish').checked,
    },
    download_dir: folder.value,
    peer_port: Number(port.value),
    seed_by_default: $<HTMLInputElement>('#seed-by-default').checked,
    webtorrent_trackers: trackers,
    webtorrent_stun_server: stun,
  };
}

export function initSettings({
  accepted,
  send,
  sync,
  confirmSettings,
  refreshAfterWrite,
  command,
  notice,
}: SettingsHost) {
  const dialog = $<HTMLDialogElement>('#settings-dialog');
  const folder = $<HTMLInputElement>('#download-dir');
  const automaticImages = $<HTMLInputElement>('#external-images-automatic');
  const storageUI = new StorageUI(
    send,
    sync,
    refreshAfterWrite,
    () => void saveSettings('reviewMove'),
  );
  let settingsSave: Promise<boolean> = Promise.resolve(true);
  let settingsEditVersion = 0;
  let imageSettingsVersion = 0,
    savedImageSettingsVersion = 0;
  let savedForm: Settings;
  let unconfirmed: Settings | undefined;
  let rejected: ConfigurationConflict | null = null;

  function latest() {
    const value = accepted();
    if (!value) throw Error('Settings unavailable');
    return value.settings;
  }
  function changesFor(form: Settings) {
    return settingsChanges(latest(), savedForm, form, !!capabilities()?.gateway_server);
  }
  function reviewedMove(form: Settings) {
    const edit = changesFor(form);
    if (edit.expected && edit.expected.download_dir !== latest().download_dir) {
      throw new ConfigurationConflict(
        'The download folder changed. Review the move again.',
        'download_dir',
        latest(),
      );
    }
    return edit;
  }

  function saveSettings(reason: Submission['reason'] = 'edit'): Promise<boolean> {
    const form = readForm();
    if (!form) {
      settingsStatus('');
      return Promise.resolve(false);
    }
    const submission = {
      reason,
      form,
      version: settingsEditVersion,
      imageVersion: imageSettingsVersion,
      automatic: automaticImages.checked,
    };
    // Read the controls now, but compare them only after the previous write has settled.
    settingsSave = settingsSave.then(() => persist(submission));
    return settingsSave;
  }
  async function persist({ reason, form, version, imageVersion, automatic }: Submission) {
    if (!accepted()) return false;
    if (unconfirmed) {
      try {
        if (!(await confirmSettings())) throw Error('Settings unavailable');
        savedForm = confirmedForm(savedForm, unconfirmed, latest());
        unconfirmed = undefined;
      } catch (error) {
        if (version === settingsEditVersion) $('#settings-error').textContent = String(error);
        return false;
      }
    }
    // A previous review may have replaced this path while the save was waiting.
    if (form.download_dir !== folder.value) form.download_dir = savedForm.download_dir;
    // Only manual mode edits the list. Keep the last accepted gateways,
    // including a save queued by blur just before switching to automatic.
    if (form.browser_dht_mode === 'automatic') form.browser_gateways = savedForm.browser_gateways;
    const { settings, expected, changed } = changesFor(form);
    if (rejected) {
      if (version === settingsEditVersion) $('#settings-error').textContent = rejected.message;
      return false;
    }
    if (reason === 'edit' && !changed && imageVersion <= savedImageSettingsVersion) {
      savedForm = form;
      return true;
    }
    if (version === settingsEditVersion) {
      settingsStatus('Saving…');
      $('#settings-error').textContent = '';
    }
    try {
      const changedPort = settings.peer_port !== latest().peer_port;
      if (
        capabilities()?.download_directory &&
        (reason === 'reviewMove' || form.download_dir !== savedForm.download_dir)
      ) {
        const moved = await storageUI.configure(form.download_dir, () => reviewedMove(form));
        if (!moved) {
          if (folder.value === form.download_dir) folder.value = latest().download_dir;
          if (version === settingsEditVersion) settingsStatus('');
          return false;
        }
        folder.value = form.download_dir = latest().download_dir;
      } else if (reason === 'retryGateway' || changed) {
        try {
          await command({ type: 'configure', settings, expected });
        } catch (error) {
          if (!(error instanceof ConfigurationConflict)) unconfirmed = form;
          throw error;
        }
      }
      savedForm = form;
      if (imageVersion > savedImageSettingsVersion) {
        await command({ type: 'set_image_preferences', update: { scope: 'global', automatic } });
        savedImageSettingsVersion = imageVersion;
      }
      if (version === settingsEditVersion) settingsStatus('Saved');
      if (changedPort) notice('Restart FeedTorrent to apply the listening port.');
      return true;
    } catch (error) {
      if (error instanceof ConfigurationConflict) {
        if (
          error.field === 'download_dir' &&
          (form.download_dir === savedForm.download_dir ||
            form.download_dir === error.current.download_dir)
        ) {
          folder.value = error.current.download_dir;
          savedForm = { ...savedForm, download_dir: folder.value };
        } else rejected = error;
      }
      if (version === settingsEditVersion) {
        settingsStatus('');
        $('#settings-error').textContent = String(error);
      }
      return false;
    } finally {
      // A review can replace a stale path even if the move was declined or interrupted.
      if (folder.value === latest().download_dir && folder.value !== savedForm.download_dir)
        savedForm = { ...savedForm, download_dir: folder.value };
    }
  }
  function render(state: Snapshot | null, connected: boolean) {
    storageUI.render(state, connected);

    const gateway = state?.dht_gateway;
    $('#dht-gateway-status').textContent =
      gateway?.error || (gateway?.running ? `Listening on ${gateway.listen}` : 'Off');
    $('#dht-gateway-status').classList.toggle('transfer-error', !!gateway?.error);
    $('#dht-gateway-retry').hidden = !gateway?.error;
    $<HTMLButtonElement>('#dht-gateway-retry').disabled = !connected;
    if (dialog.open && imageSettingsVersion === savedImageSettingsVersion)
      automaticImages.checked = !!accepted()?.automatic;
  }
  async function flush() {
    if (dialog.open) {
      if (!(await saveSettings())) throw Error('Fix Settings before updating.');
    } else if (!(await settingsSave)) throw Error('Settings could not be saved.');
  }

  const controls = document.querySelectorAll<
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  >('#settings-form input, #settings-form select, #settings-form textarea');
  async function close() {
    const version = settingsEditVersion;
    if ((await saveSettings()) && version === settingsEditVersion) dialog.close();
  }
  $('#dht-gateway-retry').onclick = () => {
    void saveSettings('retryGateway');
  };
  function renderDhtMode() {
    $('#browser-gateway-field').hidden =
      !capabilities()?.gateway_client ||
      $<HTMLSelectElement>('#browser-dht-mode').value !== 'manual';
  }
  $<HTMLSelectElement>('#browser-dht-mode').addEventListener('change', renderDhtMode);
  $('#settings-open').onclick = () => {
    const view = accepted();
    if (!view) return;
    savedForm = view.settings;
    unconfirmed = undefined;
    rejected = null;
    $<HTMLTextAreaElement>('#browser-gateways').value = (savedForm.browser_gateways || []).join(
      '\n',
    );
    $<HTMLSelectElement>('#browser-dht-mode').value = savedForm.browser_dht_mode ?? 'automatic';
    renderDhtMode();
    void services()
      .storage()
      .then((info) => {
        if (info)
          $('#browser-storage').textContent =
            `Browser storage · ${Math.round((info.usage || 0) / 1024 / 1024)} MiB used · ${Math.round((info.quota || 0) / 1024 / 1024)} MiB quota`;
      });
    savedImageSettingsVersion = imageSettingsVersion;
    $<HTMLSelectElement>('#dht-bridge').value = savedForm.dht_bridge ?? 'disabled';
    const gateway = savedForm.dht_gateway || { enabled: false, listen: '127.0.0.1:8793' };
    $<HTMLInputElement>('#dht-gateway-enabled').checked = gateway.enabled;
    $<HTMLInputElement>('#dht-gateway-publish').checked = !!gateway.allow_publish;
    $<HTMLInputElement>('#dht-gateway-listen').value = gateway.listen;
    $('#dht-gateway-listen-error').textContent = '';
    folder.value = savedForm.download_dir;
    $<HTMLInputElement>('#peer-port').value = String(savedForm.peer_port);
    $<HTMLInputElement>('#seed-by-default').checked = savedForm.seed_by_default;
    $<HTMLTextAreaElement>('#webtorrent-trackers').value = (
      savedForm.webtorrent_trackers || []
    ).join('\n');
    $<HTMLInputElement>('#webtorrent-stun-server').value = savedForm.webtorrent_stun_server ?? '';
    $('#webtorrent-trackers-error').textContent = '';
    $('#webtorrent-stun-server-error').textContent = '';
    automaticImages.checked = view.automatic;
    $('#settings-error').textContent = '';
    for (const input of controls) input.removeAttribute('aria-invalid');
    settingsStatus('');
    dialog.showModal();
    void storageUI.refresh();
  };
  for (const input of controls) {
    input.addEventListener('input', () => {
      settingsEditVersion++;
      if (rejected) {
        // Only another edit of the rejected field can overwrite its newer value.
        const { field, current } = rejected;
        const control = field === 'dht_gateway' ? 'dht-gateway-listen' : field.replaceAll('_', '-');
        if (input.id === control) {
          savedForm =
            field === 'dht_gateway'
              ? {
                  ...savedForm,
                  dht_gateway: { ...savedForm.dht_gateway, listen: current.dht_gateway.listen },
                }
              : { ...savedForm, [field]: current[field] };
          rejected = null;
        }
      }
      if (input.id === 'external-images-automatic') ++imageSettingsVersion;
      input.removeAttribute('aria-invalid');
      const fieldError = document.getElementById(input.id + '-error');
      if (fieldError) fieldError.textContent = '';
      settingsStatus('');
      $('#settings-error').textContent = '';
    });
    input.addEventListener('change', () => {
      void saveSettings();
    });
  }
  $('#settings-form').onsubmit = (event) => {
    event.preventDefault();
    void saveSettings();
  };
  $('#settings-form').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      void saveSettings();
    }
  });

  return { render, close, flush };
}
