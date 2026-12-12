import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepTapsFromPinningToasts } from './toastTap';

// A toast touched on a phone used to stay for good: the tap's emulated
// mouse "enter" makes sonner expand the stack and pause every timer, and a
// touch never "leaves". The tap's end is now kept from turning into mouse
// events, so nothing pins, and nothing is dismissed either (the first fix
// dismissed every toast on screen).

let stop: () => void;

function touchEnd(target: Element): boolean {
  const e = new Event('touchend', { bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e.defaultPrevented;
}

beforeEach(() => {
  document.body.innerHTML = `
    <section aria-label="Notifications">
      <ol data-sonner-toaster>
        <li data-sonner-toast data-type="default"><div data-title>Added "Song"</div><button>Undo</button><a href="/x">Open</a></li>
        <li data-sonner-toast data-type="default"><div data-title>Saved</div></li>
      </ol>
    </section>
    <p id="page">Page</p>`;
  stop = keepTapsFromPinningToasts(document);
});
afterEach(() => stop());

const title = (text: string) => [...document.querySelectorAll('[data-title]')].find((e) => e.textContent === text)!;

describe('keepTapsFromPinningToasts', () => {
  it('a tap on a toast does not become the mouse hover that pins the stack', () => {
    expect(touchEnd(title('Added "Song"'))).toBe(true);
    expect(touchEnd(title('Saved'))).toBe(true);
  });

  it('the gap between toasts counts too (the hover is on the whole list)', () => {
    expect(touchEnd(document.querySelector('[data-sonner-toaster]')!)).toBe(true);
  });

  it('buttons and links inside a toast still get their click', () => {
    expect(touchEnd(document.querySelector('button')!)).toBe(false);
    expect(touchEnd(document.querySelector('a')!)).toBe(false);
  });

  it('a tap anywhere else is left alone, and after stop nothing listens', () => {
    expect(touchEnd(document.getElementById('page')!)).toBe(false);
    stop();
    expect(touchEnd(title('Saved'))).toBe(false);
  });

  it('dismisses no toast: both are still there', () => {
    touchEnd(title('Added "Song"'));
    expect(document.querySelectorAll('[data-sonner-toast]').length).toBe(2);
  });
});
