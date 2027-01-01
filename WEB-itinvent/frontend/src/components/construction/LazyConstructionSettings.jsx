import { lazy, Suspense } from 'react';
import { LinearProgress } from '@mui/material';

const SettingsDialog = lazy(() => import('./ConstructionObjectSettingsDialog'));

export default function LazyConstructionSettings({ open, ...props }) {
  if (!open) return null;
  return (
    <Suspense fallback={<LinearProgress aria-label="Загрузка настроек площадки" />}>
      <SettingsDialog open {...props} />
    </Suspense>
  );
}
