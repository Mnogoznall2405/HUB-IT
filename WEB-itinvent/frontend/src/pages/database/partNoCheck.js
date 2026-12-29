import { useEffect, useMemo, useRef, useState } from 'react';

import { warehousePartNoCheckAPI } from '../../api/warehousePartNoCheck';
import { isUsableHubPartNo } from './warehouse1cShared';

const CHUNK_SIZE = 500;

/** Ключ сравнения PART_NO: без регистра и лишних пробелов. */
export const normalizePartNoKey = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export const readItemPartNo = (item) => String(item?.PART_NO ?? item?.part_no ?? '').trim();

// Один и тот же код в разных филиалах может проверяться по разным справочникам.
const branchKey = (item) => Number(item?.branch_no ?? item?.BRANCH_NO) || 0;
const scopedKey = (branch, code) => branch ? JSON.stringify([branch, normalizePartNoKey(code)]) : normalizePartNoKey(code);

export const collectPartNos = (groupedData, byBranch = false) => {
  const result = new Map();
  Object.values(groupedData || {}).forEach((locations) => {
    Object.values(locations || {}).forEach((items) => {
      (items || []).forEach((item) => {
        const text = readItemPartNo(item);
        if (!isUsableHubPartNo(text)) return;
        const branch = byBranch ? branchKey(item) : 0;
        const key = scopedKey(branch, text);
        if (key && !result.has(key)) result.set(key, byBranch ? { text, branch } : text);
      });
    });
  });
  return result;
};

/** true — PART_NO есть, но в номенклатуре 1С такого кода нет (проверка отработала). */
export const isPartNoMissingIn1C = (missingPartNos, partNo, item) => {
  if (!missingPartNos || !missingPartNos.size || !isUsableHubPartNo(partNo)) return false;
  return missingPartNos.has(scopedKey(branchKey(item), partNo));
};

/**
 * Проверяем коды порциями в рамках одного филиала. Ошибка одной базы
 * не должна помечать коды отсутствующими или останавливать другие филиалы.
 */
export function useMissingPartNos({ dbKey = '', enabled = true, groupedData }) {
  const [missing, setMissing] = useState(() => new Set());
  const stateRef = useRef(new Set());
  const partNos = useMemo(() => (enabled ? collectPartNos(groupedData, true) : new Map()), [enabled, groupedData]);

  useEffect(() => {
    stateRef.current = new Set();
    setMissing(new Set());
  }, [dbKey, enabled]);

  useEffect(() => {
    const state = stateRef.current;
    if (!enabled) return undefined;
    const fresh = [...partNos].filter(([key]) => !state.has(key));
    if (!fresh.length) return undefined;
    let cancelled = false;
    (async () => {
      const batches = new Map();
      for (const [key, { text, branch }] of fresh) {
        if (!batches.has(branch)) batches.set(branch, []);
        batches.get(branch).push([key, text]);
      }
      for (const [branch, entries] of batches) {
        for (let start = 0; start < entries.length; start += CHUNK_SIZE) {
          if (cancelled) return;
          const chunk = entries.slice(start, start + CHUNK_SIZE);
          const codes = chunk.map(([, text]) => text);
          let answer;
          try {
            answer = branch
              ? await warehousePartNoCheckAPI.check(codes, branch)
              : await warehousePartNoCheckAPI.check(codes);
          } catch {
            break;
          }
          if (cancelled) return;
          if (!answer.available) break;
          chunk.forEach(([key]) => state.add(key));
          const absent = answer.missing.map((code) => scopedKey(branch, code));
          if (absent.length) setMissing((prev) => new Set([...prev, ...absent]));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [enabled, partNos, dbKey]);

  return missing;
}
