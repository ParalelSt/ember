import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTapToDismiss } from './toastTap';

// A toast touched on a phone used to stay for good (sonner pauses while the
// pointer is over it, and a touch never "leaves"): a tap now dismisses it.

let stop: () => void;
const dismiss = vi.fn();

function pointer(type: string, target: Element, init: { pointerType?: string; x?: number; y?: number; id?: number } = {}) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { pointerType: init.pointerType ?? 'touch', clientX: init.x ?? 10, clientY: init.y ?? 10, pointerId: init.id ?? 1 });
  target.dispatchEvent(e);
}

function tap(target: Element, pointerType = 'touch') {
  pointer('pointerdown', target, { pointerType });
  pointer('pointerup', target, { pointerType });
}

beforeEach(() => {
  document.body.innerHTML = `
    <ol data-sonner-toaster>
      <li data-sonner-toast data-type="default" data-dismissible="true"><div data-title>Added "Song"</div><button>Undo</button></li>
      <li data-sonner-toast data-type="loading" data-dismissible="true"><div data-title>Downloading</div></li>
      <li data-sonner-toast data-type="default" data-dismissible="false"><div data-title>Stays</div></li>
    </ol>
    <p id="page">Page</p>`;
  dismiss.mockReset();
  stop = installTapToDismiss(document, dismiss);
});
afterEach(() => stop());

const title = (text: string) => [...document.querySelectorAll('[data-title]')].find((e) => e.textContent === text)!;

describe('installTapToDismiss', () => {
  it('a tap on a toast dismisses it', () => {
    tap(title('Added "Song"'));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('a pen tap counts too, a mouse click does not (hover to read stays)', () => {
    tap(title('Added "Song"'), 'pen');
    expect(dismiss).toHaveBeenCalledTimes(1);
    tap(title('Added "Song"'), 'mouse');
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('a swipe is left to sonner', () => {
    const t = title('Added "Song"');
    pointer('pointerdown', t, { x: 10 });
    pointer('pointerup', t, { x: 80 });
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('its buttons keep their own job', () => {
    tap(document.querySelector('button')!);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('a loading toast, or one that is not dismissible, stays', () => {
    tap(title('Downloading'));
    tap(title('Stays'));
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('a tap anywhere else does nothing, and after stop nothing listens', () => {
    tap(document.getElementById('page')!);
    expect(dismiss).not.toHaveBeenCalled();
    stop();
    tap(title('Added "Song"'));
    expect(dismiss).not.toHaveBeenCalled();
  });
});
