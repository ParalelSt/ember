import { describe, expect, it } from 'vitest';
import { shellSwSwitch } from './switch';

describe('shellSwSwitch', () => {
  it('is on unless the host says off', () => {
    expect(shellSwSwitch({})).toBe('on');
    expect(shellSwSwitch({ EMBER_SHELL_SW: '' })).toBe('on');
    expect(shellSwSwitch({ EMBER_SHELL_SW: 'on' })).toBe('on');
    expect(shellSwSwitch({ EMBER_SHELL_SW: 'anything' })).toBe('on');
  });

  it('takes the usual spellings of off', () => {
    for (const v of ['off', 'OFF', ' off ', '0', 'false']) expect(shellSwSwitch({ EMBER_SHELL_SW: v }), v).toBe('off');
  });
});
