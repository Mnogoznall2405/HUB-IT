import React, { useEffect, useMemo, useState } from 'react';
import { Box, Chip, Stack, Typography } from '@mui/material';
import UsbOutlinedIcon from '@mui/icons-material/UsbOutlined';
import { DetailCard, ListPager } from './ComputerDrawer';

const PAGE_SIZE = 5;

export const formatUsbTs = (ts) => {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '-';
  return new Date(value * 1000).toLocaleString('ru-RU');
};

export const usbDeviceTitle = (item) => {
  const name = item?.friendly_name || [item?.vendor, item?.product].filter(Boolean).join(' ');
  return name || item?.pnp_device_id || 'USB-устройство';
};

export default function ComputerUsbList({ usb }) {
  const [page, setPage] = useState(0);
  const items = useMemo(() => (Array.isArray(usb?.items) ? usb.items.filter(Boolean) : []), [usb]);
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  useEffect(() => {
    setPage((current) => Math.min(current, pages - 1));
  }, [pages]);
  const clampedPage = Math.min(page, pages - 1);
  const pageRows = items.slice(clampedPage * PAGE_SIZE, clampedPage * PAGE_SIZE + PAGE_SIZE);

  return (
    <DetailCard
      title="USB-устройства"
      icon={<UsbOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}
      data-testid="computer-usb"
    >
      {items.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Данных о USB-устройствах нет: их присылает агент версии 1.4.14 и выше, либо к компьютеру ничего не подключали.
        </Typography>
      ) : (
        <Stack spacing={1}>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            Устройств: {items.length} · Обновлено: {formatUsbTs(usb?.collected_at)}
          </Typography>
          <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
            {pageRows.map((item, index) => (
              <Box key={`${item.pnp_device_id || item.serial || 'usb'}|${index}`} sx={{ py: 1, borderBottom: index === pageRows.length - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}>
                <Stack spacing={0.35} sx={{ minWidth: 0 }}>
                  <Stack direction="row" spacing={0.7} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap">
                    <Typography variant="body2" sx={{ fontWeight: 700, minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
                      {usbDeviceTitle(item)}
                    </Typography>
                    {item.present ? <Chip size="small" color="warning" label="сейчас подключено" /> : null}
                  </Stack>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                    {item.size_gb ? `${item.size_gb} ГБ · ` : ''}Серийный №: {item.serial || '-'}
                    {item.serial && item.has_unique_serial === false ? ' · без своего номера' : ''}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                    Первый раз: {formatUsbTs(item.first_connected_at)} · Последний: {formatUsbTs(item.last_connected_at)}
                  </Typography>
                </Stack>
              </Box>
            ))}
          </Box>
          <ListPager page={clampedPage} pages={pages} onChange={setPage} label="USB-устройствам" />
        </Stack>
      )}
    </DetailCard>
  );
}
