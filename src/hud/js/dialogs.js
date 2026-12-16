// Modal dialogs (confirm a whole-folder restore, name a moment) and the little toasts with an Undo button.
import { el, $, fmtFull, fmtBytes } from './util.js';

let openModal = null;

export const modalIsOpen = () => openModal !== null;

function modal({ title, build, confirmLabel, danger = false, focus }) {
  return new Promise((resolve) => {
    const backdrop = el('div', 'backdrop');
    const box = el('div', 'modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const body = el('div', 'modal-body');
    const cancel = el('button', 'btn', 'Cancel');
    const ok = el('button', `btn ${danger ? 'danger' : 'primary'}`, confirmLabel);
    cancel.type = ok.type = 'button';
    const actions = el('div', 'modal-actions');
    actions.append(cancel, ok);
    box.append(el('h2', 'modal-title', title), body, actions);
    backdrop.append(box);

    const previouslyFocused = document.activeElement;
    const close = (result) => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.classList.add('leaving');
      setTimeout(() => backdrop.remove(), 160);
      openModal = null;
      previouslyFocused?.focus?.();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      } else if (e.key === 'Tab') {
        const items = [...box.querySelectorAll('button, input')].filter((n) => !n.disabled);
        const first = items[0];
        const last = items.at(-1);
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => close(null));
    backdrop.addEventListener('pointerdown', (e) => e.target === backdrop && close(null));

    const collect = build(body, { confirm: () => ok.click() });
    ok.addEventListener('click', () => close({ value: collect?.() }));
    $('#modal-root').append(backdrop);
    openModal = backdrop;
    (focus?.(box) ?? ok).focus();
  });
}

/** Show exactly what a whole-folder restore will do, and ask. Resolves true/false. */
export async function confirmFolderRestore(plan, timeMs) {
  const result = await modal({
    title: 'Restore the whole folder?',
    confirmLabel: 'Restore folder',
    danger: true,
    focus: (box) => box.querySelector('.btn:not(.danger)'),
    build(body) {
      body.append(el('p', 'modal-lead', `Everything goes back to how it was on ${fmtFull(timeMs)}.`));
      const counts = el('div', 'plan-counts');
      counts.append(
        pill(plan.restore.length, 'files restored', 'changed'),
        pill(plan.trash.length, 'moved to trash', 'deleted'),
        pill(plan.unchanged, 'already the same', 'same'),
      );
      body.append(counts);
      const list = el('div', 'plan-list');
      const add = (items, label, cls) => {
        for (const item of items.slice(0, 150)) {
          const row = el('div', 'plan-row');
          row.append(el('span', `badge ${cls}`, item.action ?? 'to trash'), el('span', 'plan-path', item.path), el('span', 'dim', fmtBytes(item.size ?? 0)));
          list.append(row);
        }
        if (items.length > 150) list.append(el('div', 'plan-more', `…and ${items.length - 150} more ${label}`));
      };
      add(plan.restore, 'restored files', 'changed');
      add(plan.trash, 'files', 'deleted');
      if (plan.restore.length + plan.trash.length === 0) list.append(el('div', 'plan-more', 'The folder already matches that moment. Nothing would change.'));
      body.append(list);
      body.append(
        el('p', 'modal-safe', 'Nothing is lost: your current files are saved first, new files go to .timestone/trash instead of being deleted, and the moment just before is kept on the timeline so you can undo.'),
      );
    },
  });
  return result !== null && plan.restore.length + plan.trash.length > 0;
}

/** Ask for a name for a moment. Resolves the text, or null. */
export async function promptLabel(timeMs) {
  let input;
  const result = await modal({
    title: 'Add a label here',
    confirmLabel: 'Add label',
    focus: () => input,
    build(body, { confirm }) {
      body.append(el('p', 'modal-lead', `Mark ${fmtFull(timeMs)} so you can find it again.`));
      input = el('input', 'text-input');
      input.type = 'text';
      input.maxLength = 120;
      input.placeholder = 'for example: before teacher feedback';
      input.addEventListener('keydown', (e) => e.key === 'Enter' && input.value.trim() && confirm());
      body.append(input);
      return () => input.value.trim();
    },
  });
  return result?.value || null;
}

function pill(n, text, cls) {
  const p = el('div', `pill ${cls}`);
  p.append(el('b', '', String(n)), el('span', '', text));
  return p;
}

/**
 * A message bar between the panels and the buttons. It sits in the page (it never floats over anything),
 * so its Undo button can always be reached. Messages with an action (Undo) stay a little longer.
 * @param {{type?: 'ok'|'warn'|'error', action?: {label: string, onClick: () => void}, ms?: number}} [opts]
 */
export function toast(message, { type = 'ok', action, ms = 9000 } = {}) {
  const node = el('div', `toast ${type}`);
  node.append(el('span', 'toast-text', message));
  const dismiss = () => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 220);
  };
  if (action) {
    const b = el('button', 'toast-action', action.label);
    b.type = 'button';
    b.addEventListener('click', () => {
      dismiss();
      action.onClick();
    });
    node.append(b);
  }
  const close = el('button', 'toast-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', dismiss);
  node.append(close);
  const stack = $('#toasts');
  stack.append(node);
  while (stack.children.length > 3) stack.firstElementChild.remove(); // the oldest bars make room
  if (ms > 0) setTimeout(dismiss, ms);
  return dismiss;
}
