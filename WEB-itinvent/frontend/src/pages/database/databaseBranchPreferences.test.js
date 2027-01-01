import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DATABASE_BRANCH_FILTERS_CACHE_KEY,
  captureBranchFilterEdits,
  getBranchForDatabase,
  mergeServerBranchFilters,
  normalizeDatabaseBranchFilters,
  readCachedBranchFilters,
  resolveValidatedBranch,
  schedulePersistBranchFilters,
  setBranchForDatabase,
  flushPersistBranchFilters,
} from './databaseBranchPreferences';

describe('databaseBranchPreferences', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    flushPersistBranchFilters();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('normalizes and stores branch filters per database', () => {
    expect(normalizeDatabaseBranchFilters({
      main: ' HQ ',
      '': 'Ignored',
      remote: '',
      branch2: 'Remote',
    })).toEqual({
      main: 'HQ',
      remote: '',
      branch2: 'Remote',
    });

    const filters = setBranchForDatabase('main', 'HQ');
    expect(filters).toEqual({ main: 'HQ' });
    expect(localStorage.getItem(DATABASE_BRANCH_FILTERS_CACHE_KEY)).toBe(JSON.stringify({ main: 'HQ' }));
    expect(getBranchForDatabase('main')).toBe('HQ');
  });

  it('stores explicit all-branches choice as an empty value', () => {
    setBranchForDatabase('main', 'HQ');
    const filters = setBranchForDatabase('main', '');
    expect(filters).toEqual({ main: '' });
    expect(localStorage.getItem(DATABASE_BRANCH_FILTERS_CACHE_KEY)).toBe(JSON.stringify({ main: '' }));
    expect(getBranchForDatabase('main')).toBe('');
  });

  it('replaces cache from server payload', () => {
    setBranchForDatabase('main', 'HQ');
    const merged = mergeServerBranchFilters({ remote: 'Remote' });
    expect(merged).toEqual({ remote: 'Remote' });
    expect(readCachedBranchFilters()).toEqual({ remote: 'Remote' });
  });

  it('validates branch against available branches', () => {
    const branches = [{ BRANCH_NAME: 'HQ' }, { BRANCH_NAME: 'Remote' }];
    expect(resolveValidatedBranch('HQ', branches)).toBe('HQ');
    expect(resolveValidatedBranch('Missing', branches)).toBe('');
    expect(resolveValidatedBranch('', branches)).toBe('');
  });

  it('debounces server persistence', async () => {
    const patchFn = vi.fn().mockResolvedValue({});
    schedulePersistBranchFilters(patchFn, { main: 'HQ' });

    expect(patchFn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(399);
    expect(patchFn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await Promise.resolve();

    expect(patchFn).toHaveBeenCalledTimes(1);
    expect(patchFn).toHaveBeenCalledWith({ database_branch_filters: { main: 'HQ' } });
  });

  it('persists both catalogues when a fast switch also clears the original filter', async () => {
    const patchFn = vi.fn().mockResolvedValue({});
    schedulePersistBranchFilters(patchFn, { main: 'HQ' });
    schedulePersistBranchFilters(patchFn, { remote: 'Stock' });
    schedulePersistBranchFilters(patchFn, { main: '' });
    await vi.advanceTimersByTimeAsync(400);
    expect(patchFn).toHaveBeenCalledTimes(1);
    expect(patchFn).toHaveBeenCalledWith({ database_branch_filters: { main: '', remote: 'Stock' } });
  });

  it('queues an explicit object selection after an in-flight save and protects it from older settings', async () => {
    let finish;
    const patchFn = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({});
    schedulePersistBranchFilters(patchFn, { main: 'HQ' });
    await vi.advanceTimersByTimeAsync(400);
    schedulePersistBranchFilters(patchFn, { main: 'Old' });
    const immediate = schedulePersistBranchFilters(patchFn, { main: 'Project' }, { immediate: true });
    const readStarted = captureBranchFilterEdits();
    expect(patchFn).toHaveBeenCalledTimes(1);
    finish();
    await immediate;
    expect(patchFn).toHaveBeenCalledTimes(2);
    expect(patchFn).toHaveBeenLastCalledWith({ database_branch_filters: { main: 'Project' } });
    expect(mergeServerBranchFilters({ main: 'HQ', other: 'Remote' }, readStarted))
      .toEqual({ main: 'Project', other: 'Remote' });
    expect(mergeServerBranchFilters({ main: 'New' }, captureBranchFilterEdits())).toEqual({ main: 'New' });
  });

  it('serializes writes and drops queued changes on account reset', async () => {
    let finish;
    const patchFn = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({});
    schedulePersistBranchFilters(patchFn, { main: 'HQ' });
    await vi.advanceTimersByTimeAsync(400);
    schedulePersistBranchFilters(patchFn, { main: 'Remote' });
    await vi.advanceTimersByTimeAsync(400);
    expect(patchFn).toHaveBeenCalledTimes(1);
    flushPersistBranchFilters();
    schedulePersistBranchFilters(patchFn, { main: 'New' });
    await vi.advanceTimersByTimeAsync(400);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(patchFn).toHaveBeenCalledTimes(2);
    expect(patchFn).toHaveBeenLastCalledWith({ database_branch_filters: { main: 'New' } });
  });

  it('persists explicit all-branches choice to the server', async () => {
    const patchFn = vi.fn().mockResolvedValue({});
    schedulePersistBranchFilters(patchFn, { main: '' });

    vi.advanceTimersByTime(400);
    await Promise.resolve();

    expect(patchFn).toHaveBeenCalledWith({ database_branch_filters: { main: '' } });
  });
});
