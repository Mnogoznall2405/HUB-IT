import React, { useEffect, useRef, useState } from 'react';
import {
  Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, MenuItem,
  Stack, TextField, Typography,
} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { computersFleetAPI } from '../../api/computersFleet';
import { scanInstallPackagesAPI } from '../../api/scanInstallPackages';

const LABELS = { compliant: 'Соответствуют', outdated: 'Устарели', missing: 'Не установлены', unverified: 'Версия не подтверждена', unknown: 'Нет данных' };
const text = (value, fallback = 'нет данных') => (typeof value === 'string' && value.trim() ? value : fallback);

export default function SoftwareStandard({ scope, canCatalog }) {
  const [expanded, setExpanded] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalog, setCatalog] = useState([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [packageId, setPackageId] = useState('');
  const [q, setQ] = useState('');
  const [minimum, setMinimum] = useState('');
  const [branch, setBranch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [visible, setVisible] = useState(50);
  const controllerRef = useRef(null);

  useEffect(() => {
    setResult(null);
    setLoading(false);
    return () => controllerRef.current?.abort();
  }, [scope]);
  useEffect(() => {
    if (!expanded || !catalogOpen || !canCatalog) return undefined;
    const controller = new AbortController();
    setCatalogLoading(true);
    setCatalog([]);
    setCatalogError('');
    scanInstallPackagesAPI.getPackages({ signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setCatalog(Array.isArray(data?.packages) ? data.packages.filter((item) => item && item.ok === true && typeof item.package_id === 'string') : []);
    }).catch(() => {
      if (!controller.signal.aborted) setCatalogError('Не удалось загрузить каталог.');
    }).finally(() => { if (!controller.signal.aborted) setCatalogLoading(false); });
    return () => controller.abort();
  }, [expanded, catalogOpen, canCatalog]);

  const invalidate = () => {
    controllerRef.current?.abort();
    setLoading(false);
    setError('');
    setResult(null);
  };

  const submit = async (event) => {
    event.preventDefault();
    const name = q.trim();
    const version = minimum.trim();
    if (!name || name.length > 120 || !/^[vV]?[0-9]{1,9}(?:\.[0-9]{1,9}){0,7}$/.test(version) || branch.trim().length > 160) {
      invalidate();
      setError('Укажите точное название и числовую минимальную версию.');
      return;
    }
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError('');
    setResult(null);
    setVisible(50);
    try {
      const data = await computersFleetAPI.getCompliance({ q: name, minimum: version, branch: branch.trim(), scope, signal: controller.signal });
      if (!controller.signal.aborted) setResult(data && typeof data === 'object' ? data : {});
    } catch (err) {
      if (!controller.signal.aborted) setError(text(err?.response?.data?.detail, 'Не удалось проверить версии.'));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const items = Array.isArray(result?.items) ? result.items.filter((item) => item && typeof item === 'object') : [];
  return (
    <Accordion expanded={expanded} onChange={(_event, value) => {
      setExpanded(value);
      if (!value) {
        controllerRef.current?.abort();
        setLoading(false);
      }
    }} disableGutters sx={{ mb: 2 }}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ minHeight: 44 }}><Typography>Проверить стандарт</Typography></AccordionSummary>
      <AccordionDetails>
        {canCatalog ? (
          <Accordion expanded={catalogOpen} onChange={(_event, value) => setCatalogOpen(value)} disableGutters>
            <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ minHeight: 44 }}><Typography>Одобренный каталог</Typography></AccordionSummary>
            <AccordionDetails>
              {catalogError ? <Alert severity="error">{catalogError}</Alert> : null}
              {catalogLoading ? <Typography role="status">Загружаем каталог…</Typography> : null}
              {!catalogLoading && !catalogError && catalog.length === 0 ? <Typography>Нет одобренных пакетов.</Typography> : null}
              <TextField select label="Пакет из каталога" value={packageId} fullWidth disabled={catalogLoading} onChange={(event) => {
                const id = event.target.value;
                const item = catalog.find((entry) => entry.package_id === id);
                invalidate();
                setPackageId(id);
                if (item) {
                  setQ(id === 'hub-desktop' ? 'HUB Desktop' : text(item.display_name, ''));
                  setMinimum(text(item.version, ''));
                }
              }}>
                <MenuItem value="">Не выбран</MenuItem>
                {catalog.map((item) => <MenuItem value={item.package_id} key={item.package_id}>{text(item.display_name, item.package_id)} · {text(item.version)}</MenuItem>)}
              </TextField>
            </AccordionDetails>
          </Accordion>
        ) : null}
        <Box component="form" onSubmit={submit}>
          <Stack spacing={1} sx={{ mt: 1 }}>
            <TextField label="Точное название программы" value={q} onChange={(event) => { invalidate(); setPackageId(''); setQ(event.target.value); }} inputProps={{ maxLength: 120 }} fullWidth />
            <TextField label="Минимальная версия" value={minimum} onChange={(event) => { invalidate(); setPackageId(''); setMinimum(event.target.value); }} inputProps={{ maxLength: 80 }} fullWidth />
            <TextField label="Филиал (точное название, необязательно)" value={branch} onChange={(event) => { invalidate(); setBranch(event.target.value); }} inputProps={{ maxLength: 160 }} fullWidth />
            <Box><Button type="submit" variant="outlined" disabled={loading} sx={{ minHeight: 44 }}>Проверить версии</Button></Box>
          </Stack>
        </Box>
        {error ? <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert> : null}
        <Typography role="status" aria-live="polite" variant="body2">{loading ? 'Проверяем версии…' : result ? `Проверено компьютеров: ${typeof result.total === 'number' ? result.total : items.length}` : ''}</Typography>
        {result ? (
          <>
            <Typography variant="body2">{Object.entries(LABELS).map(([key, label]) => `${label}: ${typeof result.counts?.[key] === 'number' ? result.counts[key] : 0}`).join(' · ')}</Typography>
            {result.truncated === true ? <Alert severity="info">Показана ограниченная часть результатов.</Alert> : null}
            {items.slice(0, visible).map((item, index) => (
              <Typography key={`${text(item.mac_address, '')}-${index}`} variant="body2" sx={{ my: 0.6, overflowWrap: 'anywhere' }}>
                {text(item.hostname)} · {text(item.branch_name)} · {text(LABELS[item.status], 'Нет данных')} · установленная версия: {text(item.installed_version)}
                {item.portable === true ? ' · найдена Portable-копия (не подтверждает установку)' : ''}
              </Typography>
            ))}
            {visible < items.length ? <Button sx={{ minHeight: 44 }} onClick={() => setVisible((value) => value + 50)}>Показать ещё</Button> : null}
          </>
        ) : null}
      </AccordionDetails>
    </Accordion>
  );
}
