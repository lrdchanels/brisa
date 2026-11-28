// Short status messages floating at the bottom right (role=status, announced by screen readers).

export type ToastKind = 'ok' | 'error';

let timer: ReturnType<typeof setTimeout> | undefined;

export function toast(text: string, kind: ToastKind = 'ok'): void {
  let t = document.querySelector<HTMLElement>('.toast');
  if (!t) {
    t = Object.assign(document.createElement('div'), { className: 'toast', hidden: true });
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    document.body.append(t);
  }
  const box = t;
  box.textContent = text;
  box.className = `toast ${kind}`;
  box.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(
    () => {
      box.hidden = true;
    },
    kind === 'error' ? 8000 : 4000,
  );
}
