import { useLayoutEffect, useRef } from 'react';
import { Box, LinearProgress } from '@mui/material';
import { TaskDetailHeader } from './detail/TaskDetailHeader';

export default function TaskDetailShell({
  task,
  ui,
  theme,
  statusMeta,
  priorityMeta,
  transferLabel = '',
  isTransferReminder = false,
  mobileTitle = 'Задача',
  onBack,
  backLabel = 'К списку',
  onCopyLink,
  isMobile = false,
  compactHeader = false,
  contentMode = 'scroll',
  archiveComments = false,
  actionMenuItems = [],
  onActionMenuSelect,
  onOpenParent,
  loading = false,
  navigation,
  inlineHeader = false,
  section = 'overview',
  children,
}) {
  const content = useRef(null);
  const overview = useRef({ id: null, top: 0 });
  useLayoutEffect(() => {
    if (overview.current.id !== task?.id) overview.current = { id: task?.id, top: 0 };
    content.current.scrollTop = section === 'overview' ? overview.current.top : 0;
  }, [section, task?.id]);

  return (
    <Box sx={{
      flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column',
      ...(isMobile && {
        pt: 'env(safe-area-inset-top, 0px)',
        pb: 'env(safe-area-inset-bottom, 0px)',
      }),
    }}>
      {!inlineHeader && <TaskDetailHeader
        task={task}
        statusMeta={statusMeta}
        priorityMeta={priorityMeta}
        transferLabel={transferLabel}
        isTransferReminder={isTransferReminder}
        mobileTitle={mobileTitle}
        onBack={onBack}
        backLabel={backLabel}
        onCopyLink={onCopyLink}
        mobile={isMobile}
        compact={compactHeader}
        archiveComments={archiveComments}
        actionMenuItems={actionMenuItems}
        onActionMenuSelect={onActionMenuSelect}
        onOpenParent={onOpenParent}
        ui={ui}
        theme={theme}
      />}
      {navigation}
      <Box
        data-testid="task-detail-content"
        data-content-mode={contentMode}
        ref={content}
        onScroll={event => { if (section === 'overview') overview.current.top = event.currentTarget.scrollTop; }}
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: contentMode === 'fill' ? 'hidden' : 'auto',
          ...(contentMode === 'fill' ? { display: 'flex', flexDirection: 'column' } : {}),
        }}
      >
        {loading && <LinearProgress sx={{ mb: 1.2, borderRadius: 999 }} />}
        {children}
      </Box>
    </Box>
  );
}
