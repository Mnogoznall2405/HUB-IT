import { useState } from 'react';
import { useAssistantRoute } from '../../components/layout/AssistantOutlet';
import { Box } from '@mui/material';
import { TaskDiscussionUploadContext } from '../../components/chat/TaskDiscussionToolbarContext';
import TaskQueue from './TaskQueue';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import {
  getTransferActReminderLabel,
  isTransferActUploadTask,
} from '../../lib/hubTaskIntegrations';
import TasksDetailWorkspace from '../../components/hub/tasks/TasksDetailWorkspace';
import { useTasksDetailSlice, useTasksUiSlice } from './TasksPageContext';

export default function TasksDetailPanel() {
  const { user, hasPermission } = useAuth();
  const { search } = useLocation();
  const explicitTab = new URLSearchParams(search).get('task_tab');
  const ui = useTasksUiSlice();
  const detail = useTasksDetailSlice();

  const selected = new URLSearchParams(search).get('task')?.trim();
  const current = String(detail.detailsTask?.id) === selected ? detail.detailsTask : null;
  const desk = !ui.isMobile && detail.selectedTaskView === 'overview';
  const [drafts] = useState(() => new Map());
  const [uploading, setUploading] = useState(false);
  const { dockWidth } = useAssistantRoute();
  const workspace = (
    <TasksDetailWorkspace
      key={JSON.stringify([user?.id, current?.id])}
      drafts={drafts}
      discussionUploading={uploading}
      task={current}
      viewer={user}
      canWriteChat={hasPermission('chat.write')}
      assistantAllowed={hasPermission('chat.ai.sandbox')}
      defaultDiscussion={!explicitTab}
      loading={detail.detailsLoading}
      isMobile={ui.isMobile}
      ui={ui.ui}
      theme={ui.theme}
      selectedMobileTaskView={detail.selectedMobileTaskView}
      selectedTaskTab={detail.selectedTaskTab}
      selectedTaskView={detail.selectedTaskView}
      taskDiscussionChatEnabled={detail.detailDiscussionEnabled}
      archiveComments={detail.detailArchiveComments}
      discussionOpening={detail.discussionOpening}
      discussionError={detail.discussionError}
      discussionConversationId={detail.discussionConversationId}
      discussionMessageId={detail.discussionMessageId}
      reopeningTaskId={detail.reopeningTaskId}
      comments={detail.detailsComments}
      onCommentsVisible={detail.markVisibleCommentsSeen}
      statusLog={detail.detailsStatusLog}
      activityLoading={detail.detailsActivityLoading}
      commentBody={detail.detailsCommentBody}
      commentSaving={detail.detailsCommentSaving}
      uploadingAttachment={detail.uploadingAttachment}
      canEditTask={detail.canEditTask}
      canDeleteTask={detail.canDeleteTask}
      canUploadFiles={detail.canUploadFiles}
      canUpdateTaskChecklist={detail.canUpdateTaskChecklist}
      canOpenTransferActUpload={ui.canOpenTransferActUpload}
      canStartTask={detail.canStartTask}
      canSubmitTask={detail.canSubmitTask}
      canReviewTask={detail.canReviewTask}
      canCloseTask={detail.canCloseTask}
      canReopenTask={detail.canReopenTask}
      getTransferActReminderLabel={getTransferActReminderLabel}
      isTransferActUploadTask={isTransferActUploadTask}
      formatDateTime={ui.formatDateTime}
      formatFileSize={ui.formatFileSize}
      getInitials={ui.getInitials}
      statusMeta={ui.statusMeta}
      priorityMeta={ui.priorityMeta}
      onBack={detail.closeTaskDetails}
      backLabel={detail.taskBackLabel}
      onBackFromChecklist={detail.closeMobileTaskChecklist}
      onCopyLink={() => void detail.handleCopyTaskLink(
        detail.detailsTask?.id,
        !ui.isMobile && !explicitTab && detail.detailDiscussionEnabled ? undefined : detail.selectedTaskTab,
        detail.selectedTaskView,
      )}
      onShareLink={detail.nativeTaskShareAvailable
        ? () => void detail.handleShareTaskLink(
          detail.detailsTask,
          !ui.isMobile && !explicitTab && detail.detailDiscussionEnabled ? undefined : detail.selectedTaskTab,
          detail.selectedTaskView,
        )
        : undefined}
      onOpenEditTask={detail.openEditTask}
      onDeleteTask={(task) => void detail.handleDeleteTask(task)}
      onOpenTaskDiscussion={detail.handleOpenTaskDiscussion}
      onRetryTaskDiscussion={detail.retryTaskDiscussion}
      onToggleChecklistItem={detail.handleToggleTaskChecklistItem}
      onAddChecklistItem={detail.handleAddTaskChecklistItem}
      onUploadAttachment={detail.handleUploadAttachment}
      onDownloadAttachment={detail.handleDownloadAttachment}
      onDownloadReport={detail.handleDownloadReport}
      onTabChange={detail.setTaskDetailTab}
      onViewChange={detail.setTaskDetailView}
      onCommentChange={detail.setDetailsCommentBody}
      onAddComment={() => void detail.handleAddTaskComment()}
      onOpenMobileChecklist={detail.openMobileTaskChecklist}
      onOpenTransferActReminder={detail.openTransferActReminder}
      onStartTask={detail.handleStartTask}
      onReopenTask={detail.handleOpenReopenTask}
      onOpenSubmitTask={detail.setSubmitTask}
      onOpenReviewTask={detail.setReviewTask}
      onOpenCloseTask={detail.setCloseTask}
      renderChecklist={detail.renderTaskChecklist}
      onOpenTask={detail.openTaskById}
      onCreateSubtask={detail.openSubtaskDialog}
    />
  );
  return <Box sx={{ flex: 1, minHeight: 0, display: 'flex', containerType: 'inline-size', containerName: 'task-frame' }}>
    <Box sx={{ flex: 1, minWidth: 0, display: 'flex', containerType: 'inline-size', containerName: 'task-desk',
      '@container task-frame (min-width: 1260px)': desk && dockWidth ? { mr: `${dockWidth + 8}px` } : {} }}>
      <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex',
        '@container task-desk (max-width: 1070px)': { flexDirection: 'column' } }}>
        {desk && <TaskQueue current={current} selected={selected} viewer={user} onOpen={detail.openTaskById}
          disabled={uploading || detail.detailsCommentSaving || detail.uploadingAttachment} />}
        <TaskDiscussionUploadContext.Provider value={setUploading}>
          {workspace}
        </TaskDiscussionUploadContext.Provider>
      </Box>
    </Box>
  </Box>;
}
