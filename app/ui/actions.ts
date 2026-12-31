type Lucide = {
  icons: Record<string, unknown>;
  createElement: (node: unknown, attrs: Record<string, string>) => SVGElement;
};
export function icon(name: string) {
  const lucide = (window as unknown as { lucide: Lucide }).lucide;
  const key = name.replace(/(^|-)([a-z0-9])/g, (_, __, letter: string) => letter.toUpperCase());
  const svg = lucide.createElement(lucide.icons[key], {});
  for (const [key, value] of Object.entries({
    'aria-hidden': 'true',
    focusable: 'false',
    width: '16',
    height: '16',
  }))
    svg.setAttribute(key, value);
  return svg;
}
/** Avoid replacing descendants during polling, including an active pointer press. */
export function action(
  control: HTMLElement,
  name: string | null,
  label: string,
  text = false,
  tooltip: boolean | string = true,
) {
  const signature = JSON.stringify([name, label, text, tooltip]);
  if (control.dataset.action === signature) return;
  control.dataset.action = signature;
  control.setAttribute('aria-label', label);
  control.classList.toggle('icon-action', !text);
  if (tooltip && !text)
    control.dataset.actionTooltip = typeof tooltip === 'string' ? tooltip : label;
  else delete control.dataset.actionTooltip;
  control.replaceChildren(
    ...(name ? [icon(name)] : []),
    ...(text ? [document.createTextNode(label)] : []),
  );
}
type Intent = string | { target: object; version?: string | number };
function sameIntent(before: Intent, now: Intent) {
  if (typeof before === 'string' || typeof now === 'string') return before === now;
  return before.target === now.target && before.version === now.version;
}
/** A press can only activate its original action and target. */
export function bindAction(control: HTMLElement, intent: () => Intent, run?: () => void) {
  // A keyboard click can occur during a pointer press, or while Space
  // is held. Neither activation consumes the other one's intent.
  let pointer: Intent | null = null;
  let space: Intent | null = null;
  control.addEventListener('pointerdown', () => {
    pointer = intent();
  });
  control.addEventListener('pointercancel', () => {
    pointer = null;
  });
  control.addEventListener('keydown', (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (event.repeat) event.preventDefault();
    else if (event.key === ' ') space = intent();
  });
  control.addEventListener('keyup', (event) => {
    if (event.key !== ' ') return;
    if (space !== null && !sameIntent(space, intent())) event.preventDefault();
    space = null;
  });
  control.addEventListener('blur', () => {
    space = null;
  });
  control.addEventListener('click', (event) => {
    if (event.detail > 0) {
      const before = pointer;
      pointer = null;
      if (before !== null && !sameIntent(before, intent())) {
        // Labels and radio buttons also have native activation behavior.
        event.preventDefault();
        return;
      }
    }
    run?.();
  });
}
export function setupActions() {
  const tip = document.createElement('span');
  tip.className = 'action-tooltip';
  tip.id = 'action-tooltip';
  tip.role = 'tooltip';
  tip.hidden = true;
  document.body.append(tip);
  let current: HTMLElement | null = null,
    held: HTMLElement | null = null;
  let press: { id: number; x: number; y: number; control: HTMLElement; timer: number } | null =
    null;
  const trigger = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>('[data-action-tooltip]') : null;
  const supportsHold = (control: HTMLElement) => !!control.closest('[data-action-hold]');
  const available = (control: HTMLElement) =>
    !!control.dataset.actionTooltip &&
    !control.matches(':disabled') &&
    control.getClientRects().length > 0;
  const observer = new MutationObserver(() => {
    if (current) render(current);
  });
  function hide() {
    observer.disconnect();
    if (current) {
      const ids = (current.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== tip.id);
      if (ids.length) current.setAttribute('aria-describedby', ids.join(' '));
      else current.removeAttribute('aria-describedby');
    }
    current = null;
    tip.hidden = true;
  }
  function render(control: HTMLElement) {
    if (!available(control)) {
      hide();
      return;
    }
    tip.textContent = control.dataset.actionTooltip!;
    tip.hidden = false;
    const r = control.getBoundingClientRect(),
      t = tip.getBoundingClientRect();
    tip.style.left =
      Math.max(8, Math.min(innerWidth - t.width - 8, r.left + (r.width - t.width) / 2)) + 'px';
    tip.style.top =
      (r.bottom + t.height + 12 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - t.height - 6)) +
      'px';
  }
  function show(control: HTMLElement | null) {
    if (current === control) return;
    hide();
    if (!control || !available(control)) return;
    current = control;
    const description = control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', description ? description + ' ' + tip.id : tip.id);
    render(control);
    observer.observe(control, {
      attributes: true,
      attributeFilter: ['data-action-tooltip', 'disabled', 'hidden'],
    });
  }
  function cancelPress() {
    if (!press) return;
    clearTimeout(press.timer);
    press = null;
  }
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'touch') show(trigger(e.target));
  });
  document.addEventListener('pointerout', (e) => {
    if (
      e.pointerType !== 'touch' &&
      current === trigger(e.target) &&
      current !== trigger(e.relatedTarget)
    )
      hide();
  });
  document.addEventListener('focusin', (e) => show(trigger(e.target)));
  document.addEventListener('focusout', hide);
  document.addEventListener('pointerdown', (e) => {
    cancelPress();
    held = null;
    hide();
    const control = trigger(e.target);
    if (
      e.pointerType !== 'touch' ||
      !e.isPrimary ||
      !control ||
      !supportsHold(control) ||
      !available(control)
    )
      return;
    const timer = window.setTimeout(() => {
      if (!press || !available(control)) return;
      held = control;
      show(control);
    }, 500);
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, control, timer };
  });
  document.addEventListener('pointermove', (e) => {
    if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10)
      cancelPress();
  });
  document.addEventListener('pointerup', (e) => {
    if (press?.id === e.pointerId) cancelPress();
  });
  document.addEventListener('pointercancel', (e) => {
    if (press?.id === e.pointerId) cancelPress();
  });
  document.addEventListener('contextmenu', (e) => {
    const control = trigger(e.target);
    if (control && (control === press?.control || control === held)) e.preventDefault();
  });
  // A touch hold opens help; consume the click browsers may synthesize on release.
  document.addEventListener(
    'click',
    (e) => {
      if (e.target instanceof Node && held?.contains(e.target)) {
        held = null;
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
  document.addEventListener('click', (e) => {
    const control = trigger(e.target);
    if (control?.hasAttribute('data-tooltip-tap')) show(control);
    else hide();
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        cancelPress();
        if (current) {
          if (supportsHold(current) || current.hasAttribute('data-tooltip-tap')) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
          hide();
        }
      }
      if (e.key === 'Enter' || e.key === ' ') held = null;
    },
    true,
  );
  const dismiss = () => {
    cancelPress();
    hide();
  };
  document.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss);
  window.addEventListener('hashchange', dismiss);
  const actions: Record<string, [string, string, boolean?]> = {
    'settings-open': ['settings', 'Settings'],
    'open-button': ['plus', 'Open'],
    'sections-button': ['menu', 'Sections'],
    'news-refresh': ['refresh-cw', 'Refresh'],
    'news-previous': ['chevron-left', 'Previous'],
    'news-next': ['chevron-right', 'Next'],
    'catalog-previous': ['chevron-left', 'Previous'],
    'catalog-next': ['chevron-right', 'Next'],
    'creation-copy-magnet': ['magnet', 'Copy magnet'],
    'creation-download': ['file-down', 'Download .torrent'],
    'post-copy': ['magnet', 'Copy post magnet'],
    'post-refresh': ['refresh-cw', 'Refresh'],
    'post-open-latest': ['chevrons-right', 'Open latest version'],
    'own-copy': ['magnet', 'Copy post magnet'],
    'own-new-page': ['file-plus-2', 'New page'],
    'creation-new-page': ['file-plus-2', 'New page'],
    'own-add-files': ['plus', 'Add files'],
    'creation-add-files': ['plus', 'Add files'],
    'creation-delete': ['trash-2', 'Delete draft'],
    'own-retry': ['rotate-cw', 'Retry'],
    'publishing-keys-open': ['key-round', 'Manage keys', true],
    'reader-load-images': ['image', 'Load external images now', true],
    'reader-post-remove': ['trash-2', 'Delete post…', true],
  };
  for (const [id, [glyph, label, text]] of Object.entries(actions)) {
    const el = document.getElementById(id);
    if (el) action(el, glyph, label, text, id !== 'sections-button');
  }
}
