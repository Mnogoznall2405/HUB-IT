import './taskMotion.css';
import { lazy, Suspense, useContext, useMemo, useState, useEffect, useLayoutEffect, useRef } from 'react';
import {
  Box,
  Button,
  Stack,
  Tab,
  Tabs,
  Typography,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import AttachFile from '@mui/icons-material/AttachFile';
import SubjectRounded from '@mui/icons-material/SubjectRounded';
import DownloadIcon from '@mui/icons-material/Download';
import MarkdownRenderer from '../MarkdownRenderer';
import {
  TaskActivityTabs,
  TaskContextSidebar,
  TaskMobileChecklistScreen,
  TaskMobileDetailScreen,
  TaskPrimaryActions,
} from './detail';
import { TaskControlHeader, TaskAssistant } from './detail/TaskControl';
import useFirstTaskMessage from './detail/useFirstTaskMessage';
import TaskSideDiscussion from './detail/TaskSideDiscussion';
import { DayAssistantContext } from '../../dashboard/DayAssistantContext';
import { taskPerspective } from '../../dashboard/taskPerspective';
import TaskDetailShell from './TaskDetailShell';
import TaskDiscussionFiles from './detail/TaskDiscussionFiles';
import TaskDetailChecklist from './TaskDetailChecklist';
import TaskSubtasksSection from './TaskSubtasksSection';
import TaskAttachmentPreviewDialog, { useTaskAttachmentPreview } from './TaskAttachmentPreviewDialog';
import TaskPresenceIndicator from './TaskPresenceIndicator';
import { TaskDiscussionToolbarContext } from '../../chat/TaskDiscussionToolbarContext';
import { getOfficeSubtlePanelSx } from '../../../theme/officeUiTokens';
import { hideMobileScrollbarSx } from '../../../pages/tasks/taskFormatters';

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
  upload,
  uploading,
}) {
  if (!task) return null;
  const quickSubtask = !Number(task.subtasks_total) && !task.subtasks?.length
    && task.capabilities?.can_create_subtask === true && onCreateSubtask;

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

      <Box component="section" aria-label="Описание задачи"
        sx={getOfficeSubtlePanelSx(ui, { borderRadius: '11px', bgcolor: ui.panelSolid, overflowWrap: 'anywhere' })}>
        <Box sx={{ px: 2, py: 1.75 }}>
          <Typography component="h2" sx={{ display: 'flex', alignItems: 'center', gap: 0.9,
            fontSize: 14, fontWeight: 700, color: ui.textSecondary, mb: 1 }}>
            <SubjectRounded sx={{ fontSize: 20, color: ui.isDark ? 'primary.light' : 'primary.main' }} />
            Описание задачи
          </Typography>
          {String(task.description || '').trim() ? (
            <Box sx={{ overflowX: 'auto', '& > div': { fontSize: 16, lineHeight: 1.55 },
              '& p': { whiteSpace: 'pre-line' }, '& li::marker': { color: ui.iconMuted } }}>
              <MarkdownRenderer value={task.description} />
            </Box>
          ) : (
            <Typography variant="body2" sx={{ color: ui.mutedText }}>
              Описание задачи не заполнено.
            </Typography>
          )}
        </Box>
        {(quickSubtask || upload) && <Stack direction="row" useFlexGap flexWrap="wrap"
          sx={{ borderTop: '1px solid', borderColor: ui.borderSoft, bgcolor: ui.panelBg,
            borderRadius: '0 0 11px 11px', gap: 1, px: 1, py: 0.75,
            '& .MuiButton-root': { color: ui.textSecondary, px: 1, fontSize: 13 },
            '& .MuiButton-startIcon': { color: ui.iconMuted } }}>
          {quickSubtask && <Button startIcon={<AddIcon />} onClick={() => onCreateSubtask(task)}>Подзадача</Button>}
          {upload && <Button component="label" disabled={uploading} startIcon={<AttachFile />}>
            {uploading ? 'Загрузка…' : 'Прикрепить файл'}
            <input type="file" hidden onChange={event => {
              const file = event.target.files?.[0];
              if (file) upload(file);
              event.target.value = '';
            }} />
          </Button>}
        </Stack>}
      </Box>

      {renderChecklist(task)}

      {!quickSubtask && <TaskSubtasksSection
        task={task}
        ui={ui}
        statusMeta={statusMeta}
        onOpenTask={onOpenTask}
        onCreateSubtask={onCreateSubtask}
      />}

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
  viewer,
  canWriteChat = false,
  assistantAllowed,
  drafts,
  discussionUploading = false,
  defaultDiscussion = true,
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
  onCommentsVisible,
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
  const [presenceHost, setPresenceHost] = useState(null);
  const presenceSlot = <Box ref={setPresenceHost} sx={{ flex: '0 0 auto', width: isMobile ? 40 : 62, height: 32 }} />;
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

  const desktopOverview = Boolean(task && !isMobile && resolvedTaskView === 'overview');
  const perspective = task && taskPerspective(task, viewer);
  const openAssistant = useContext(DayAssistantContext);
  const [showAssistant, setShowAssistant] = useState(false);
  const hasAssistant = desktopOverview && assistantAllowed && !!openAssistant && !!viewer?.id;
  const inlineTab = hasAssistant && showAssistant ? 'assistant'
    : discussionAvailable && defaultDiscussion ? 'discussion' : selectedTaskTab;
  function switchPane(value) {
    if (discussionUploading) return;
    setShowAssistant(value === 'assistant');
    if (value !== 'assistant') onTabChange(value);
  }
  const [request, setRequest] = useState(null);
  const firstMessage = useFirstTaskMessage(task?.id, viewer?.id, discussionAvailable && canWriteChat, drafts);
  const { draft, setDraft } = firstMessage;
  const canTransferDraft = canWriteChat && !isMobile && !firstMessage.sending && !firstMessage.failed && !firstMessage.files.length;
  const commentInput = useRef(null);
  const panel = useRef(null);
  useEffect(() => {
    if (request && !archiveComments && inlineTab === 'comments' && commentInput.current) {
      if (!commentBody) onCommentChange(request.text);
      commentInput.current.focus();
      setRequest(null);
    }
  }, [archiveComments, inlineTab, request, commentBody, onCommentChange]);
  // OpenCode can remain open while permissions and upload state change.
  const replyTarget = useRef(null);
  const allowReply = hasAssistant && discussionAvailable && canWriteChat && !loading && !discussionUploading && !firstMessage.sending;
  useLayoutEffect(() => {
    if (!allowReply || request) return;
    replyTarget.current = text => {
      switchPane('discussion');
      setRequest({ text, fromAssistant: true });
      requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest' }));
      return true;
    };
    return () => { replyTarget.current = null; };
  });
  function askStatus() {
    switchPane(discussionAvailable ? 'discussion' : 'comments');
    setRequest({ text: task.is_overdue
      ? 'Добрый день! Срок по задаче прошёл. Подскажите, что уже готово, что осталось и какой новый срок реалистичен?'
      : 'Добрый день! Подскажите, как продвигается задача и успеваете ли вы к сроку?' });
    panel.current?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <TaskDetailShell
      inlineHeader={desktopOverview}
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
      navigation={!desktopOverview && task && selectedMobileTaskView !== 'checklist' ? (
        <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, px: isMobile ? 0 : 1.25, borderBottom: '1px solid', borderColor: ui.borderSoft }}>
          <Tabs value={resolvedTaskView} onChange={(_, value) => onViewChange(value)} aria-label="Режим карточки задачи"
            sx={{ flex: 1, minWidth: 0, minHeight: 44,
              '& .MuiTab-root': { minHeight: 44, minWidth: isMobile ? 0 : 92, flex: isMobile ? '1 1 auto' : undefined, px: isMobile ? 0.5 : 1.5, textTransform: 'none', fontWeight: 800, fontSize: isMobile ? '0.8125rem' : '0.875rem', '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -3 } } }}>
            <Tab value="overview" label="Задача" />
            {discussionAvailable ? <Tab value="discussion" label="Обсуждение" /> : null}
            <Tab value="canvas" label="Доска" />
          </Tabs>
          {presenceSlot}
          <Box ref={setToolbar} sx={{ display: 'flex', alignItems: 'center', minWidth: 0, flexShrink: 0 }} />
        </Box>
      ) : null}
      loading={loading}
    >
      <Box
        data-testid="task-detail-workspace-content"
        sx={{
          px: isMobile ? 0 : { xs: 1, md: 1.25 },
          containerType: desktopOverview ? 'inline-size' : undefined,
          py: isMobile || desktopOverview ? 0 : fillSelected ? 0.5 : 1.1,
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
          <TaskPresenceIndicator key={task.id} taskId={task.id} host={presenceHost} compact={isMobile} />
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
                    draftRequest={canTransferDraft ? request : null}
                    pendingText={canTransferDraft ? draft : ''}
                    onDraftHandled={occupied => { setRequest(null); if (!occupied) setDraft(''); }}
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
            <>
              <TaskControlHeader presence={presenceSlot} discussionUploading={discussionUploading} task={task} viewer={viewer} perspective={perspective} ui={ui}
                onBack={onBack} backLabel={backLabel} onOpenTask={onOpenTask} onCopyLink={onCopyLink}
                onAsk={!loading && !firstMessage.sending && (!archiveComments || (discussionAvailable && canWriteChat)) ? askStatus : null}
                onEdit={canEditTask(task) ? () => onOpenEditTask(task) : null}
                transferLabel={isTransferActUploadTask(task) ? getTransferActReminderLabel(task) : ''}
                workflow={<TaskPrimaryActions task={task} inline canStartTask={canStartTask(task)}
                  canSubmitTask={canSubmitTask(task)} canReviewTask={canReviewTask(task)}
                  canReopenTask={canReopenTask(task)} reopening={reopeningTaskId === String(task.id)}
                  canOpenTransferActUpload={canOpenTransferActUpload(task)}
                  onStartTask={onStartTask} onOpenSubmitTask={onOpenSubmitTask} onOpenReviewTask={onOpenReviewTask}
                  onReopenTask={onReopenTask} onOpenTransferActReminder={onOpenTransferActReminder} />}
                menu={[
                  canEditTask(task) && { key: 'edit', label: 'Редактировать', run: () => onOpenEditTask(task) },
                  { key: 'board', label: 'Доска', run: () => onViewChange('canvas') },
                  discussionAvailable && canWriteChat && !firstMessage.sending && !firstMessage.files.length && { key: 'chat', label: 'Развернуть обсуждение', run: () => onViewChange('discussion') },
                  onShareLink && { key: 'share', label: 'Поделиться', run: onShareLink },
                  canCloseTask(task) && { key: 'close', label: 'Закрыть', run: () => onOpenCloseTask(task) },
                  canDeleteTask(task) && { key: 'delete', label: 'Удалить', tone: 'danger', run: () => onDeleteTask(task) },
                ].filter(Boolean)}>
                <TaskContextSidebar expanded task={task} ui={ui} theme={theme} statusMeta={statusMeta(task.status)}
                  priorityMeta={priorityMeta(task.priority)} transferLabel={getTransferActReminderLabel(task)}
                  isTransferReminder={isTransferActUploadTask(task)} formatDateTime={formatDateTime} />
              </TaskControlHeader>
              <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.04fr) minmax(375px, 1fr)',
                '@container (max-width: 784px)': { gridTemplateColumns: 'minmax(0,1fr)' },
                gap: 1.75, alignItems: 'start', minWidth: 0 }}>
              <Stack className="hub-task-overview" spacing={1.25} sx={{ minWidth: 0 }}>
                <TaskDetailOverviewSections
                  upload={canUploadFiles(task) ? file => void onUploadAttachment(task.id, file) : null}
                  uploading={uploadingAttachment}
                  task={task}
                  ui={ui}
                  formatDateTime={formatDateTime}
                  onDownloadReport={onDownloadReport}
                  renderChecklist={checklistRenderer}
                  statusMeta={statusMeta}
                  onOpenTask={onOpenTask}
                  onCreateSubtask={onCreateSubtask}
                />

                {!!task.attachments?.length && <Stack spacing={0.75} sx={{ p: 1.5, border: 1, borderRadius: '11px',
                  borderColor: ui.borderSoft, bgcolor: ui.panelSolid }}>
                  <Stack direction="row" alignItems="center" justifyContent="space-between">
                    <Typography fontWeight={700}>Вложения · {task.attachments.length}</Typography>
                    <Button onClick={() => switchPane('files')}>Все файлы</Button>
                  </Stack>
                  {task.attachments.slice(0, 3).map(file => (
                    <Button key={file.id} startIcon={<AttachFile />} color="inherit"
                      onClick={() => void attachmentPreview.openPreview(task, file)}
                      sx={{ justifyContent: 'flex-start', bgcolor: 'action.hover', borderRadius: '8px',
                        px: 1.25, textAlign: 'left', overflowWrap: 'anywhere' }}>
                      {file.file_name}
                    </Button>
                  ))}
                </Stack>}
              </Stack>
              <Box ref={panel} sx={{ minWidth: 0, position: 'sticky', top: 8 }}>
                <TaskActivityTabs
                  activeTab={inlineTab}
                  uploadingInChat={discussionUploading}
                  assistant={hasAssistant && <TaskAssistant task={task} userId={viewer.id}
                    returnFocus={() => panel.current?.querySelector('[role="tab"][aria-selected="true"]')?.focus()}
                    insertReply={allowReply ? text => replyTarget.current?.(text) : null}
                    onDiscuss={() => {
                      switchPane(discussionAvailable ? 'discussion' : 'comments');
                      requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest' }));
                    }}
                    question={firstMessage.question} setQuestion={firstMessage.setQuestion}
                    perspective={perspective} ui={ui} />}
                  commentInputRef={commentInput}
                  discussion={discussionAvailable && <TaskSideDiscussion taskId={task.id} canWrite={canWriteChat} firstMessage={firstMessage}
                    onExpand={discussionUploading ? null : () => onViewChange('discussion')} request={canWriteChat && inlineTab === 'discussion' ? request : null} setRequest={setRequest}
                    draft={draft} setDraft={setDraft} />}
                  onTabChange={switchPane}
                  comments={comments}
                  onCommentsVisible={onCommentsVisible}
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
              </Box>
              </Box>
            </>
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
