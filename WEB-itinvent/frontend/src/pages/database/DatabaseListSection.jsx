import { Box, Button, CircularProgress, Typography } from '@mui/material';

import { usePanelReveal } from '../../components/brand/FlowMotion';
import { countGroupedItems } from './databaseListModel';

export default function DatabaseListSection({
  dataMode,
  modeLoading,
  dataSections,
  employeeFallbackActive,
  selectedBranch,
  canAutoLoadMoreEquipment,
  loadMoreSentinelRef,
  isServerSearchActive,
  searchLoadingMore,
  loadingMoreEquipment,
  displayData,
  searchTotal,
  loadedCount,
  serverTotal,
  nextEquipmentPage,
  equipmentPagesTotal,
  photoFilterActive = false,
  canLoadMoreManually = false,
  onLoadMore = null,
}) {
  const panelRef = usePanelReveal(dataMode, !modeLoading);
  return (
    <Box key={dataMode} ref={panelRef} aria-busy={modeLoading} data-testid="inventory-list">
      {modeLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 240, py: 6 }}>
          <CircularProgress />
        </Box>
      ) : (
        <>
          {dataSections || (
            employeeFallbackActive ? null :
            (!selectedBranch && !photoFilterActive) ? (
              <Box sx={{ textAlign: 'center', py: 8 }}>
                <Typography color="text.secondary">Выберите филиал</Typography>
              </Box>
            ) : (
              <Box sx={{ textAlign: 'center', py: 8 }}>
                <Typography color="text.secondary">
                  {photoFilterActive ? 'Среди загруженных строк нет подходящей техники' : 'Нет данных'}
                </Typography>
              </Box>
            )
          )}
          {photoFilterActive && canLoadMoreManually && onLoadMore && (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 2 }}>
              <Button
                variant="outlined"
                size="small"
                onClick={onLoadMore}
                disabled={isServerSearchActive ? searchLoadingMore : loadingMoreEquipment}
              >
                Загрузить ещё
              </Button>
            </Box>
          )}
          {canAutoLoadMoreEquipment && !photoFilterActive && (
            <Box
              ref={loadMoreSentinelRef}
              data-testid="equipment-load-more-sentinel"
              sx={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 1,
                py: 3,
                minHeight: 56,
              }}
            >
              {(isServerSearchActive ? searchLoadingMore : loadingMoreEquipment) ? (
                <CircularProgress size={24} />
              ) : (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {isServerSearchActive
                    ? `Найдено ${countGroupedItems(displayData)} из ${searchTotal ?? countGroupedItems(displayData)}`
                    : `Загружено ${loadedCount} из ${serverTotal || loadedCount}`}
                  {!isServerSearchActive && nextEquipmentPage && equipmentPagesTotal > 1
                    ? ` · стр. ${Math.max(1, nextEquipmentPage - 1)}/${equipmentPagesTotal}`
                    : ''}
                </Typography>
              )}
            </Box>
          )}
        </>
      )}
    </Box>
  );
}
