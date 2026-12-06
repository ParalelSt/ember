/** The marquee used to give every title its own ResizeObserver, its own
 *  requestAnimationFrame and its own fonts-loaded callback, and a measure
 *  that changed nothing still cost a second render. Now the whole page
 *  shares one ResizeObserver and one IntersectionObserver, measures in one
 *  batched rAF pass, and a no-change measure renders nothing. */
import type { ReactNode } from 'react';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MarqueeText } from './MarqueeText';

let rafCallbacks: Array<() => void> = [];

class FakeResizeObserver {
  static constructed = 0;
  static last: FakeResizeObserver | null = null;
  observed = new Set<Element>();
  constructor(private callback: ResizeObserverCallback) {
    FakeResizeObserver.constructed += 1;
    FakeResizeObserver.last = this;
  }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.observed.clear(); }
  emit(el: Element) { this.callback([{ target: el, contentRect: new DOMRect() }] as ResizeObserverEntry[], this as unknown as ResizeObserver); }
}

class FakeIntersectionObserver {
  static constructed = 0;
  static last: FakeIntersectionObserver | null = null;
  observed = new Set<Element>();
  constructor(private callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.constructed += 1;
    FakeIntersectionObserver.last = this;
  }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.observed.clear(); }
  emit(el: Element, isIntersecting: boolean) {
    this.callback([{ target: el, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

function flushFrames() {
  const batch = rafCallbacks;
  rafCallbacks = [];
  act(() => {
    for (const run of batch) run();
  });
}

function mount(children: ReactNode = null) {
  return render(<div>{children}</div>);
}

function stubTitle(container: Element, width: number, boxWidth = 200) {
  // The ruler (the container's first child) is what the component measures.
  vi.spyOn(container.firstElementChild as Element, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
  Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => boxWidth });
}

beforeEach(() => {
  FakeResizeObserver.constructed = 0;
  FakeResizeObserver.last = null;
  FakeIntersectionObserver.constructed = 0;
  FakeIntersectionObserver.last = null;
  rafCallbacks = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MarqueeText shared observers', () => {
  it('fifty titles construct the ResizeObserver and IntersectionObserver once each', () => {
    mount(
      <>
        {Array.from({ length: 50 }, (_, i) => (
          <MarqueeText key={i} text={`Song number ${i}`} />
        ))}
      </>,
    );
    expect(FakeResizeObserver.constructed).toBe(1);
    expect(FakeIntersectionObserver.constructed).toBe(1);
    expect(FakeResizeObserver.last!.observed.size).toBe(50);
    expect(FakeIntersectionObserver.last!.observed.size).toBe(50);
  });

  it('one rAF pass measures every pending title', () => {
    const texts = Array.from({ length: 50 }, (_, i) => `Song number ${i}`);
    const { container } = mount(
      <>
        {texts.map((t, i) => (
          <MarqueeText key={i} text={t} />
        ))}
      </>,
    );
    const marquees = [...container.querySelectorAll('[data-testid="marquee"]')];
    for (const el of marquees) {
      stubTitle(el, 400);
      FakeIntersectionObserver.last!.emit(el, true);
    }
    expect(rafCallbacks.length).toBeGreaterThan(0);
    const frames = rafCallbacks.length;
    // One frame carries them all: the batch schedules once, whatever the
    // number of pending titles.
    FakeResizeObserver.last!.emit(marquees[0]);
    FakeResizeObserver.last!.emit(marquees[1]);
    FakeResizeObserver.last!.emit(marquees[2]);
    expect(rafCallbacks.length).toBe(frames);
    flushFrames();
    expect(rafCallbacks.length).toBe(0);
  });

  it('a long title gets the scrolling animation, and nothing renders again when a re-measure changes nothing', () => {
    let commits = 0;
    const { container } = mount(
      <Profiler id="marquee" onRender={() => { commits += 1; }}>
        <MarqueeText text="Midnight Drive (Extended Super Slowed Remix)" />
      </Profiler>,
    );
    const marquee = container.querySelector('[data-testid="marquee"]')!;
    const ruler = marquee.firstElementChild as HTMLElement;
    stubTitle(marquee, 400);
    FakeIntersectionObserver.last!.emit(marquee, true);
    flushFrames();
    expect(commits).toBeGreaterThan(0);
    // The box is 200 and the title 400: it scrolls.
    const track = marquee.querySelector('[data-testid="marquee-track"]')!;
    expect(track.className).toContain('ember-marquee-anim');
    expect((track as HTMLElement).style.animation).toContain('ember-marquee-loop');
    // The base commits counted the mounts; remember where they settle.
    const settled = commits;
    // Same measurements again (the observer firing twice): no new render.
    FakeResizeObserver.last!.emit(marquee);
    flushFrames();
    expect(commits).toBe(settled);
  });

  it('a title that fits stays still, whatever re-measures say', () => {
    const { container } = mount(<MarqueeText text="Short" />);
    const marquee = container.querySelector('[data-testid="marquee"]')!;
    stubTitle(marquee, 100);
    FakeIntersectionObserver.last!.emit(marquee, true);
    flushFrames();
    const track = marquee.querySelector('[data-testid="marquee-track"]')!;
    expect(track.className).not.toContain('ember-marquee-anim');
    expect((track as HTMLElement).style.animation).toBe('');
    // One copy only: nothing is scrolling, so nothing loops.
    expect(track.textContent).toBe('Short');
  });

  it('a title off screen neither measures nor animates until it is back', () => {
    const { container } = mount(<MarqueeText text="Scrolled away" />);
    const marquee = container.querySelector('[data-testid="marquee"]')!;
    stubTitle(marquee, 400);
    FakeIntersectionObserver.last!.emit(marquee, false);
    flushFrames();
    const track = marquee.querySelector('[data-testid="marquee-track"]')!;
    expect(track.className).not.toContain('ember-marquee-anim');
    FakeIntersectionObserver.last!.emit(marquee, true);
    flushFrames();
    expect(marquee.querySelector('[data-testid="marquee-track"]')!.className).toContain('ember-marquee-anim');
  });
});
