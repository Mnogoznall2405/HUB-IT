import { lazy, Suspense, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Stack,
  Tab,
  Tabs,
  Typography,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import MarkdownRenderer from '../MarkdownRenderer';
import {
  TaskActivityTabs,
  TaskContextSidebar,
  TaskMobileChecklistScreen,
  TaskMobileDetailScreen,
  TaskPrimaryActions,
} from './detail';
import TaskDetailShell from './TaskDetailShell';
import TaskDiscussionFiles from './detail/TaskDiscussionFiles';
import TaskDetailChecklist from './TaskDetailChecklist';
import TaskSubtasksSection from './TaskSubtasksSection';
import TaskAttachmentPreviewDialog, { useTaskAttachmentPreview } from './TaskAttachmentPreviewDialog';
import TaskPresenceIndicator from './TaskPresenceIndicator';
import { TaskDiscussionToolbarContext } from '../../chat/TaskDiscussionToolbarContext';
import { getOfficeSubtlePanelSx } from '../../../theme/officeUiTokens';
import { hideMobileScrollbarSx } from '../../../pages/tasks/taskFormatters';
import { buildMobileTaskActionState } from '../../../pages/tasksViewModel';

const LazyTaskCanvasWorkspace = lazy(() => import('./TaskCanvasWorkspace'));
const LazyTaskDiscussionWorkspace = lazy(() => import('./TaskDiscussionWorkspace'));

function TaskDetailOverviewSections({
  task,
  ui,
  formatDateTime,
  onDownloadReport,
  renderChecklist,
  statusMeta,
  onOpenTask,
  onCreateSubtask,
}) {
  if (!task) return null;

  return (
    <>
      {String(task.review_comment || '').trim() && (
        <Box sx={{ ...getOfficeSubtlePanelSx(ui, { p: 1.2, borderRadius: '14px' }) }}>
          <Typography sx={{ fontWeight: 800, mb: 0.45 }}>Комментарий проверки</Typography>
          <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
            {task.review_comment}
          </Typography>
        </Box>
      )}

      <Box sx={{ ...getOfficeSubtlePanelSx(ui, { p: 1.3, borderRadius: '14px' }) }}>
        <Typography sx={{ fontWeight: 800, mb: 0.7 }}>Описание задачи</Typography>
        {String(task.description || '').trim() ? (
          <MarkdownRenderer value={task.description} />
        ) : (
          <Typography variant="body2" sx={{ color: ui.mutedText }}>
            Описание задачи не заполнено.
          </Typography>
        )}
      </Box>

      {renderChecklist(task)}

      <TaskSubtasksSection
        task={task}
        ui={ui}
        statusMeta={statusMeta}
        onOpenTask={onOpenTask}
        onCreateSubtask={onCreateSubtask}
      />

      {task.latest_report && (
        <Box sx={{ ...getOfficeSubtlePanelSx(ui, { p: 1.2, borderRadius: '14px' }) }}>
          <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
            <Box>
              <Typography sx={{ fontWeight: 800 }}>Последний отчёт</Typography>
              <Typography variant="caption" sx={{ color: ui.subtleText }}>
                {formatDateTime(task.latest_report.uploaded_at)} · {task.latest_report.uploaded_by_username || '-'}
              </Typography>
            </Box>
            {task.latest_report.file_name && (
              <Button
                size="small"
                variant="outlined"
                startIcon={<DownloadIcon />}
                onClick={() => void onDownloadReport(task.latest_report)}
                sx={{ textTransform: 'none', fontWeight: 700, borderRadius: '10px' }}
              >
                Скачать
              </Button>
            )}
          </Stack>
          {task.latest_report.comment && (
            <Typography variant="body2" sx={{ mt: 0.8, whiteSpace: 'pre-wrap' }}>
              {task.latest_report.comment}
            </Typography>
          )}
        </Box>
      )}
    </>
  );
}

export default function TasksDetailWorkspace({
  task,
  loading = false,
  isMobile = false,
  ui,
  theme,
  selectedMobileTaskView = 'detail',
  selectedTaskTab = 'comments',
  selectedTaskView = 'overview',
  taskDiscussionChatEnabled = false,
  archiveComments = taskDiscussionChatEnabled,
  discussionOpening = false,
  discussionError = '',
  discussionConversationId = '',
  discussionMessageId = '',
  discussionFilesViewer = null,
  reopeningTaskId = '',
  comments = [],
  statusLog = [],
  activityLoading = false,
  commentBody = '',
  commentSaving = false,
  uploadingAttachment = false,
  canEditTask,
  canDeleteTask,
  canUploadFiles,
  canUpdateTaskChecklist,
  canOpenTransferActUpload,
  canStartTask,
  canSubmitTask,
  canReviewTask,
  canCloseTask,
  canReopenTask,
  getTransferActReminderLabel,
  isTransferActUploadTask,
  formatDateTime,
  formatFileSize,
  getInitials,
  statusMeta,
  priorityMeta,
  onBack,
  backLabel = 'К списку',
  onBackFromChecklist,
  onCopyLink,
  onShareLink,
  onOpenEditTask,
  onDeleteTask,
  onOpenTaskDiscussion,
  onRetryTaskDiscussion,
  onToggleChecklistItem,
  onAddChecklistItem,
  onUploadAttachment,
  onDownloadAttachment,
  onDownloadReport,
  onTabChange,
  onViewChange = () => {},
  onCommentChange,
  onAddComment,
  onOpenMobileChecklist,
  onOpenTransferActReminder,
  onStartTask,
  onReopenTask,
  onOpenSubmitTask,
  onOpenReviewTask,
  onOpenCloseTask,
  onOpenTask,
  onCreateSubtask,
  renderChecklist,
}) {
  const attachmentPreview = useTaskAttachmentPreview();
  const [toolbar, setToolbar] = useState(null);
  const discussionAvailable = Boolean(
    taskDiscussionChatEnabled
    && task?.capabilities?.can_open_discussion !== false,
  );
  const discussionFiles = discussionAvailable && task?.id && discussionFilesViewer && onOpenTaskDiscussion ? (
    <TaskDiscussionFiles
      key={`${discussionFilesViewer}:${task.id}`}
      taskId={task.id}
      onOpenMessage={(messageId) => onOpenTaskDiscussion(task, { replace: true, messageId })}
      formatFileSize={formatFileSize}
      formatDateTime={formatDateTime}
    />
  ) : null;
  const resolvedTaskView = selectedTaskView === 'discussion' && !discussionAvailable
    ? 'overview'
    : selectedTaskView;
  const fillSelected = Boolean(task) && (resolvedTaskView === 'discussion' || resolvedTaskView === 'canvas');
  const checklistRenderer = renderChecklist || ((taskItem) => (
    <TaskDetailChecklist
      task={taskItem}
      canUpdate={canUpdateTaskChecklist(taskItem)}
      onToggle={(itemId, done) => void onToggleChecklistItem(taskItem, itemId, done)}
      ui={ui}
    />
  ));

  const actionMenuItems = useMemo(() => {
    if (!task) return [];
    return [
      onShareLink ? { key: 'share', label: 'Поделиться' } : null,
      { key: 'copy', label: 'Копировать ссылку' },
      canEditTask(task) ? { key: 'edit', label: 'Редактировать' } : null,
      canDeleteTask(task) ? { key: 'delete', label: 'Удалить', tone: 'danger' } : null,
    ].filter(Boolean);
  }, [canDeleteTask, canEditTask, onShareLink, task]);

  const mobileActionState = useMemo(() => {
    if (!task) return null;
    return buildMobileTaskActionState(task, {
      canOpenTransferActUpload: canOpenTransferActUpload(task),
      canStart: canStartTask(task),
      canSubmit: canSubmitTask(task),
      canReview: canReviewTask(task),
      canClose: canCloseTask(task),
      canReopen: canReopenTask(task),
    });
  }, [canCloseTask, canOpenTransferActUpload, canReopenTask, canReviewTask, canStartTask, canSubmitTask, task]);

  const mobilePrimaryActions = task ? (
    <TaskPrimaryActions
      task={task}
      canOpenTransferActUpload={canOpenTransferActUpload(task)}
      canStartTask={canStartTask(task)}
      canSubmitTask={canSubmitTask(task)}
      canReviewTask={canReviewTask(task)}
      canCloseTask={canCloseTask(task)}
      canReopenTask={canReopenTask(task)}
      reopening={reopeningTaskId === String(task.id)}
      canEditTask={canEditTask(task)}
      canDeleteTask={canDeleteTask(task)}
      compactMobile={isMobile}
      onOpenTransferActReminder={onOpenTransferActReminder}
      onStartTask={onStartTask}
      onReopenTask={onReopenTask}
      onOpenSubmitTask={onOpenSubmitTask}
      onOpenReviewTask={onOpenReviewTask}
      onOpenCloseTask={onOpenCloseTask}
      onOpenEditTask={onOpenEditTask}
      onDeleteTask={onDeleteTask}
      onCopyLink={onCopyLink}
      mobileRail={isMobile}
    />
  ) : null;

  const desktopSidebarActions = task ? (
    <TaskPrimaryActions
      task={task}
      canOpenTransferActUpload={canOpenTransferActUpload(task)}
      canStartTask={canStartTask(task)}
      canSubmitTask={canSubmitTask(task)}
      canReviewTask={canReviewTask(task)}
      canCloseTask={canCloseTask(task)}
      canReopenTask={canReopenTask(task)}
      reopening={reopeningTaskId === String(task.id)}
      canEditTask={canEditTask(task)}
      canDeleteTask={canDeleteTask(task)}
      onOpenTransferActReminder={onOpenTransferActReminder}
      onStartTask={onStartTask}
      onReopenTask={onReopenTask}
      onOpenSubmitTask={onOpenSubmitTask}
      onOpenReviewTask={onOpenReviewTask}
      onOpenCloseTask={onOpenCloseTask}
      onOpenEditTask={onOpenEditTask}
      onDeleteTask={onDeleteTask}
      onCopyLink={onCopyLink}
    />
  ) : null;

  return (
    <TaskDetailShell
      task={task}
      ui={ui}
      theme={theme}
      statusMeta={statusMeta(task?.status)}
      priorityMeta={priorityMeta(task?.priority)}
      transferLabel={getTransferActReminderLabel(task)}
      isTransferReminder={isTransferActUploadTask(task)}
      mobileTitle={selectedTaskView === 'canvas'
        ? 'Доска'
        : selectedTaskView === 'discussion'
          ? 'Обсуждение'
        : selectedMobileTaskView === 'checklist'
          ? 'Чек-лист'
          : 'Задача'}
      onBack={isMobile && selectedMobileTaskView === 'checklist' ? onBackFromChecklist : onBack}
      backLabel={isMobile && selectedMobileTaskView === 'checklist' ? 'К задаче' : backLabel}
      onCopyLink={onCopyLink}
      isMobile={isMobile}
      compactHeader={fillSelected}
      contentMode={fillSelected ? 'fill' : 'scroll'}
      archiveComments={archiveComments}
      onOpenParent={onOpenTask}
      actionMenuItems={actionMenuItems}
      onActionMenuSelect={(key) => {
        if (key === 'edit') {
          onOpenEditTask(task);
          return;
        }
        if (key === 'delete') {
          void onDeleteTask(task);
          return;
        }
        if (key === 'copy') {
          void onCopyLink();
          return;
        }
        if (key === 'share') {
          void onShareLink?.();
        }
      }}
      section={selectedMobileTaskView === 'checklist' ? 'checklist' : resolvedTaskView}
      navigation={task && selectedMobileTaskView !== 'checklist' ? (
        <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, px: isMobile ? 0 : 1.25, borderBottom: '1px solid', borderColor: ui.borderSoft }}>
          <Tabs value={resolvedTaskView} onChange={(_, value) => onViewChange(value)} aria-label="Режим карточки задачи"
            sx={{ flex: 1, minWidth: 0, minHeight: 44,
              '& .MuiTab-root': { minHeight: 44, minWidth: isMobile ? 0 : 92, flex: isMobile ? '1 1 auto' : undefined, px: isMobile ? 0.5 : 1.5, textTransform: 'none', fontWeight: 800, fontSize: isMobile ? '0.8125rem' : '0.875rem', '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -3 } } }}>
            <Tab value="overview" label="Задача" />
            {discussionAvailable ? <Tab value="discussion" label="Обсуждение" /> : null}
            <Tab value="canvas" label="Доска" />
          </Tabs>
          <Box ref={setToolbar} sx={{ display: 'flex', alignItems: 'center', minWidth: 0, flexShrink: 0 }} />
        </Box>
      ) : null}
      loading={loading}
    >
      <Box
        data-testid="task-detail-workspace-content"
        sx={{
          px: isMobile ? 0 : { xs: 1, md: 1.25 },
          py: isMobile ? 0 : fillSelected ? 0.5 : 1.1,
          ...(fillSelected ? {
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          } : {}),
          bgcolor: isMobile && theme.palette.mode === 'dark' ? '#0b0b0c' : undefined,
          ...(isMobile ? hideMobileScrollbarSx : {}),
        }}
      >
        {task && selectedMobileTaskView !== 'checklist' ? (
          <TaskPresenceIndicator taskId={task.id} />
        ) : null}
        {task ? (
          resolvedTaskView === 'discussion' ? (
            <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <Suspense
                fallback={(
                  <Stack sx={{ flex: 1, minHeight: 0 }} alignItems="center" justifyContent="center">
                    <Typography variant="body2" sx={{ color: ui.mutedText }}>Загрузка обсуждения…</Typography>
                  </Stack>
                )}
              >
                <TaskDiscussionToolbarContext.Provider value={toolbar}>
                  <LazyTaskDiscussionWorkspace
                    taskId={task.id}
                    conversationId={discussionConversationId}
                    messageId={discussionMessageId}
                    loading={discussionOpening}
                    error={discussionError}
                    onRetry={onRetryTaskDiscussion}
                    onBackToTask={() => onViewChange('overview')}
                  />
                </TaskDiscussionToolbarContext.Provider>
              </Suspense>
            </Box>
          ) : resolvedTaskView === 'canvas' ? (
            <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <Suspense
                fallback={(
                  <Stack sx={{ flex: 1, minHeight: 0 }} alignItems="center" justifyContent="center">
                    <Typography variant="body2" sx={{ color: ui.mutedText }}>Загрузка редактора доски…</Typography>
                  </Stack>
                )}
              >
                <LazyTaskCanvasWorkspace task={task} theme={theme} />
              </Suspense>
            </Box>
          ) : isMobile ? (
            selectedMobileTaskView === 'checklist' ? (
              <TaskMobileChecklistScreen
                task={task}
                canUpdate={canUpdateTaskChecklist(task)}
                onToggleItem={(itemId, done) => void onToggleChecklistItem(task, itemId, done)}
                onAddItem={(text) => void onAddChecklistItem(task, text)}
                ui={ui}
                theme={theme}
              />
            ) : (
              <TaskMobileDetailScreen
                task={task}
                attachments={Array.isArray(task.attachments) ? task.attachments : []}
                discussionFiles={discussionFiles}
                canUploadFiles={canUploadFiles(task)}
                uploadingAttachment={uploadingAttachment}
                onUploadAttachment={(file) => void onUploadAttachment(task.id, file)}
                onDownloadAttachment={(attachment) => void onDownloadAttachment(task, attachment)}
                onPreviewAttachment={(attachment) => void attachmentPreview.openPreview(task, attachment)}
                onDownloadReport={(report) => void onDownloadReport(report)}
                onOpenChecklist={onOpenMobileChecklist}
                formatDateTime={formatDateTime}
                formatFileSize={formatFileSize}
                ui={ui}
                theme={theme}
                actions={mobilePrimaryActions}
                statusMeta={statusMeta}
                onOpenTask={onOpenTask}
                onCreateSubtask={onCreateSubtask}
              />
            )
          ) : (
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 1.35fr) minmax(300px, 360px)' },
                gap: 1.25,
                alignItems: 'start',
              }}
            >
              <Stack spacing={1.25} sx={{ minWidth: 0 }}>
                <TaskDetailOverviewSections
                  task={task}
                  ui={ui}
                  formatDateTime={formatDateTime}
                  onDownloadReport={onDownloadReport}
                  renderChecklist={checklistRenderer}
                  statusMeta={statusMeta}
                  onOpenTask={onOpenTask}
                  onCreateSubtask={onCreateSubtask}
                />

                <TaskActivityTabs
                  activeTab={selectedTaskTab}
                  onTabChange={onTabChange}
                  comments={comments}
                  commentsCount={Number(task.comments_count) || comments.length}
                  attachments={Array.isArray(task.attachments) ? task.attachments : []}
                  discussionFiles={discussionFiles}
                  statusLog={statusLog}
                  activityLoading={activityLoading}
                  commentBody={commentBody}
                  onCommentChange={onCommentChange}
                  onAddComment={onAddComment}
                  commentSaving={commentSaving}
                  canUploadFiles={canUploadFiles(task)}
                  onUploadAttachment={(file) => void onUploadAttachment(task.id, file)}
                  uploadingAttachment={uploadingAttachment}
                  onDownloadAttachment={(attachment) => void onDownloadAttachment(task, attachment)}
                  onPreviewAttachment={(attachment) => void attachmentPreview.openPreview(task, attachment)}
                  formatDateTime={formatDateTime}
                  formatFileSize={formatFileSize}
                  getInitials={getInitials}
                  statusMeta={statusMeta}
                  ui={ui}
                  theme={theme}
                  taskDiscussionEnabled={archiveComments}
                />
              </Stack>

              <TaskContextSidebar
                task={task}
                ui={ui}
                theme={theme}
                statusMeta={statusMeta(task?.status)}
                priorityMeta={priorityMeta(task?.priority)}
                transferLabel={getTransferActReminderLabel(task)}
                isTransferReminder={isTransferActUploadTask(task)}
                formatDateTime={formatDateTime}
                actionState={mobileActionState}
                actions={desktopSidebarActions}
              />
            </Box>
          )
        ) : (
          <Typography variant="body2" sx={{ color: ui.mutedText }}>
            {loading ? 'Загрузка карточки задачи...' : 'Карточка задачи недоступна.'}
          </Typography>
        )}
      </Box>
      <TaskAttachmentPreviewDialog preview={attachmentPreview} formatFileSize={formatFileSize} />
    </TaskDetailShell>
  );
}
