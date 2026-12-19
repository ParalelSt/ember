import { describe, expect, it } from 'vitest';
import { dataSaverActive, dataSaverSupported, withDataSaver, type DataSaverEnv } from './dataSaver';

const YT = '/api/youtube/stream/abcdefghijk';
const env = (e: Partial<DataSaverEnv>): DataSaverEnv => ({ shell: 'web', platform: null, appleWebKit: false, canPlayOpus: true, ...e });

describe('withDataSaver', () => {
  it('off, every URL is exactly what it was', () => {
    expect(withDataSaver(YT, false)).toBe(YT);
    expect(withDataSaver(`${YT}?prefetch=1`, false)).toBe(`${YT}?prefetch=1`);
  });

  it('on, a YouTube stream asks for the small copy', () => {
    expect(withDataSaver(YT, true)).toBe(`${YT}?quality=low`);
    expect(withDataSaver(`http://app${YT}?prefetch=1`, true)).toBe(`http://app${YT}?prefetch=1&quality=low`);
    expect(withDataSaver(`${YT}?quality=low`, true)).toBe(`${YT}?quality=low`);
  });

  it('on, uploads and other sources have one copy: left alone', () => {
    expect(withDataSaver('/api/uploads/u1/stream', true)).toBe('/api/uploads/u1/stream');
    expect(withDataSaver('https://jamendo.test/track/1.mp3', true)).toBe('https://jamendo.test/track/1.mp3');
  });
});

describe('dataSaverSupported', () => {
  it('never in the iPhone app (AVPlayer may not play WebM Opus)', () => {
    expect(dataSaverSupported(env({ shell: 'capacitor', platform: 'ios' }))).toBe(false);
  });

  it('never in Safari or any iPhone browser', () => {
    expect(dataSaverSupported(env({ appleWebKit: true }))).toBe(false);
  });

  it('never in the desktop app (its engine has no Opus decoder)', () => {
    expect(dataSaverSupported(env({ shell: 'tauri' }))).toBe(false);
  });

  it('in the Android app, and in browsers that play Opus', () => {
    expect(dataSaverSupported(env({ shell: 'capacitor', platform: 'android' }))).toBe(true);
    expect(dataSaverSupported(env({}))).toBe(true);
    expect(dataSaverSupported(env({ canPlayOpus: false }))).toBe(false);
  });

  it('applies only when chosen and supported', () => {
    expect(dataSaverActive(false, env({}))).toBe(false);
    expect(dataSaverActive(true, env({}))).toBe(true);
    expect(dataSaverActive(true, env({ shell: 'capacitor', platform: 'ios' }))).toBe(false);
  });
});
