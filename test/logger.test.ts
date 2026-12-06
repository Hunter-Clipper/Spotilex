// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';

afterEach(() => vi.restoreAllMocks());

describe('createLogger', () => {
  it('emits one JSON object per line in json format', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    createLogger('info', 'json').info('hello', { id: 'a', error: new Error('boom') });
    const o = JSON.parse(String(out.mock.calls[0]![0]));
    expect(o).toMatchObject({ level: 'info', msg: 'hello', id: 'a', error: 'boom' });
    expect(typeof o.time).toBe('string');
  });

  it('keeps the text format by default', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    createLogger('info').info('hello', { id: 'a' });
    expect(String(out.mock.calls[0]![0])).toMatch(/ INFO {2}hello \{"id":"a"\}$/);
  });
});
