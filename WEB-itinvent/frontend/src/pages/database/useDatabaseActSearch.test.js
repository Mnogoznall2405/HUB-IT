import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useDatabaseActSearch } from './useDatabaseActSearch';

const getLatestActs = vi.fn();
vi.mock('../../api/equipmentTransferActs', () => ({
  equipmentTransferActsAPI: { getLatestActs: (...args) => getLatestActs(...args) },
}));

it('discards a prefetched list and late replies when the selected catalog changes', async () => {
  let finishB;
  getLatestActs
    .mockResolvedValueOnce({ acts: [{ doc_no: 1846, db_id: 'A' }] })
    .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }))
    .mockResolvedValueOnce({ acts: [{ doc_no: 21, db_id: 'C' }] });
  const { result, rerender } = renderHook(
    databaseId => useDatabaseActSearch({ databaseId, searchScope: 'acts', searchQuery: '' }),
    { initialProps: 'A' },
  );
  await waitFor(() => expect(result.current.actResults[0]?.db_id).toBe('A'));
  rerender('B');
  expect(result.current.actResults).toEqual([]);
  rerender('C');
  await waitFor(() => expect(result.current.actResults[0]?.db_id).toBe('C'));
  await act(async () => finishB({ acts: [{ doc_no: 21, db_id: 'B' }] }));
  expect(result.current.actResults).toEqual([{ doc_no: 21, db_id: 'C' }]);
});
