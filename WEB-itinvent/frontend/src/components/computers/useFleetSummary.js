import { useEffect, useState } from 'react';
import { equipmentAPI } from '../../api/client';
import { scanComputerUpdatesAPI } from '../../api/scanComputerUpdates';

function isAbort(err) {
  const code = String(err?.code || '').toUpperCase();
  return code === 'ERR_CANCELED' || err?.name === 'CanceledError' || err?.name === 'AbortError';
}

// Сводка парка и каталог пакетов Scan грузятся независимо от списка:
// список не ждёт их и не перезапрашивается, когда они приходят.
export default function useFleetSummary({ filters, scope, canReadScan, analytics, revision }) {
  const [summary, setSummary] = useState(null);
  const [channel, setChannel] = useState(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const catalogKey = JSON.stringify([scope, canReadScan, revision]);
  const catalog = canReadScan && channel?.scope === scope ? channel.data : null;
  const filtersKey = JSON.stringify(filters);

  useEffect(() => {
    if (!canReadScan) {
      setChannel(null);
      return undefined;
    }
    const controller = new AbortController();
    const accept = (data) => {
      if (!controller.signal.aborted) setChannel({ scope, key: catalogKey, data });
    };
    scanComputerUpdatesAPI.catalog(controller.signal).then(accept, () => accept(null));
    return () => controller.abort();
  }, [canReadScan, scope, catalogKey]);

  useEffect(() => {
    if (canReadScan && channel?.key !== catalogKey) {
      if (channel?.scope !== scope) setSummary(null);
      return undefined;
    }
    const controller = new AbortController();
    setSummary(null);
    setError(false);
    setLoading(true);
    async function run() {
      try {
        const payload = await equipmentAPI.getComputersSummary({
          ...JSON.parse(filtersKey),
          view: 'workspace',
          analytics: analytics || undefined,
          desktop_target: catalog?.desktop?.version,
          agent_target: catalog?.agent?.version,
          desktop_published: catalog?.desktop?.published_at,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setSummary(Number.isFinite(payload?.total) ? payload : null);
        setError(false);
      } catch (err) {
        if (!controller.signal.aborted && !isAbort(err)) {
          setSummary(null);
          setError(true);
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
    void run();
    return () => controller.abort();
  }, [catalog, channel?.key, channel?.scope, scope, catalogKey, canReadScan, analytics, filtersKey]);

  return { summary, catalog, loading, error };
}
