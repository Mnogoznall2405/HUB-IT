import {
  getTransferActReminderLabel,
  isTransferActUploadTask,
} from '../../lib/hubTaskIntegrations';
import { useAuth } from '../../contexts/AuthContext';
import TasksDetailWorkspace from '../../components/hub/tasks/TasksDetailWorkspace';
import { useTasksDetailSlice, useTasksFiltersSlice, useTasksUiSlice } from './TasksPageContext';

export default function TasksDetailPanel() {
  const ui = useTasksUiSlice();
  const detail = useTasksDetailSlice();
  const filters = useTasksFiltersSlice();
  const { user, hasPermission } = useAuth();

  return (
    <TasksDetailWorkspace
      task={detail.detailsTask}
      loading={detail.detailsLoading}
      isMobile={ui.isMobile}
      ui={ui.ui}
      theme={ui.theme}
      selectedMobileTaskView={detail.selectedMobileTaskView}
      selectedTaskTab={detail.selectedTaskTab}
      selectedTaskView={detail.selectedTaskView}
      taskDiscussionChatEnabled={filters.taskDiscussionChatEnabled}
      discussionOpening={detail.discussionOpening}
      discussionError={detail.discussionError}
      discussionConversationId={detail.discussionConversationId}
      discussionMessageId={detail.discussionMessageId}
      reopeningTaskId={detail.reopeningTaskId}
      comments={detail.detailsComments}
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
        detail.selectedTaskTab,
        detail.selectedTaskView,
      )}
      onShareLink={detail.nativeTaskShareAvailable
        ? () => void detail.handleShareTaskLink(
          detail.detailsTask,
          detail.selectedTaskTab,
          detail.selectedTaskView,
        )
        : undefined}
      onOpenEditTask={detail.openEditTask}
      onDeleteTask={(task) => void detail.handleDeleteTask(task)}
      discussionFilesViewer={hasPermission('chat.read') ? user?.id : null}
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
}
