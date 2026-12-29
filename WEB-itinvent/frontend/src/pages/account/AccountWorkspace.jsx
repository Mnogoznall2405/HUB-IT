import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Stack,
  Typography,
} from '@mui/material';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import { Link } from 'react-router-dom';
import { TourButton } from '../../components/tours/TourProvider';
import MainLayout from '../../components/layout/MainLayout';
import PageShell from '../../components/layout/PageShell';
import PageTopBar from '../../components/layout/PageTopBar';
import AccountCategoryLayout from '../../components/account/AccountCategoryLayout';
import DesktopInstallerDownload from '../../components/desktop/DesktopInstallerDownload';
import MobileInstallerDownload from '../../components/mobile/MobileInstallerDownload';
import { isMobileAppWebViewRuntime } from '../../lib/mobileAppBridge';
import { isNativeShellRuntime } from '../../lib/platform';
import About from '../About';
import AdUsers from '../AdUsers';
import { AiBotsAdminSection } from './admin/AiBotsAdminSection';
import { ChatGroupsAdminSection } from './admin/ChatGroupsAdminSection';
import { FeedbackAdminSection } from './admin/FeedbackAdminSection';
import HubDesktopDeploySection from './admin/HubDesktopDeploySection';
import WorkSchedulesAdminSection from './admin/WorkSchedulesAdminSection';
import DepartmentsTab from './admin/DepartmentsTab';
import ItinventReferencesTab from './admin/ItinventReferencesTab';
import MyFilesAdminTab from './admin/MyFilesAdminTab';
import SessionsTab from './admin/SessionsTab';
import SystemSettingsSection from './admin/SystemSettingsSection';
import UsersTab from './admin/UsersTab';
import { useAccountSectionData } from './hooks/useAccountSectionData';
import { personalGridSx, personalPanelsSx } from './shared/personalLayout';
import { ProfileTab } from './profile/ProfileTab';
import AiAssistantSettingsTab from './settings/AiAssistantSettingsTab';
import AppearanceTab from './settings/AppearanceTab';
import HubItPwaSettingsCard from './settings/HubItPwaSettingsCard';
import MailDeviceSettingsCard from './settings/MailDeviceSettingsCard';
import MobileNativeAppSettingsCard from './settings/MobileNativeAppSettingsCard';
import SecurityTab from './settings/SecurityTab';
import { BrowserNotificationsSettingsCard } from './settings/notifications/BrowserNotificationsSettingsCard';
import { ChatNotificationsSettingsCard } from './settings/notifications/ChatNotificationsSettingsCard';
import { NotificationChannelsSettingsCard } from './settings/notifications/NotificationChannelsSettingsCard';
import { MobileNativeNotificationsSettingsCard } from './settings/notifications/MobileNativeNotificationsSettingsCard';
import SectionCard from './shared/SectionCard';

function AccountWorkspace({ area = 'settings' }) {
  const data = useAccountSectionData(area);
  const nativeShell = isNativeShellRuntime();
  const mobileApp = isMobileAppWebViewRuntime();

  const blockingErrorNode = data.blockingError || data.databasesError ? (
    <Stack spacing={1}>
      {data.blockingError ? (
        <Alert severity="error" onClose={() => data.setBlockingError('')}>
          {data.blockingError}
        </Alert>
      ) : null}
      {data.databasesError ? (
        <Alert severity="error" action={
          <Button color="inherit" disabled={data.databasesLoading} onClick={data.retryDatabases}>
            Повторить загрузку баз
          </Button>
        }>
          {data.databasesError}
        </Alert>
      ) : null}
    </Stack>
  ) : null;

  const securityContent = (
    <SecurityTab
      user={data.user}
      trustedDevices={data.trustedDevices}
      loading={data.securityLoading}
      resettingTwoFactor={data.resettingTwoFactor}
      linkingTrustedDevice={data.linkingTrustedDevice}
      linkTrustedDeviceOpen={data.linkTrustedDeviceOpen}
      linkTrustedDeviceLabel={data.linkTrustedDeviceLabel}
      linkTrustedDeviceError={data.linkTrustedDeviceError}
      passkeyLinkAvailable={data.passkeyLinkAvailable}
      onLinkTrustedDeviceLabelChange={data.setLinkTrustedDeviceLabel}
      onOpenLinkTrustedDevice={data.handleOpenLinkTrustedDevice}
      onCloseLinkTrustedDevice={data.handleCloseLinkTrustedDevice}
      onConfirmLinkTrustedDevice={data.handleConfirmLinkTrustedDevice}
      onReload={data.handleReloadSecurity}
      onRegenerateBackupCodes={data.handleRegenerateBackupCodes}
      onRevokeTrustedDevice={data.handleRevokeTrustedDevice}
      onResetTwoFactor={data.handleResetTwoFactor}
    />
  );

  let page;
  if (area === 'profile') {
    page = (
      <MainLayout headerMode="integrated">
        <PageShell
          ref={data.pageRef}
          sx={{
            minHeight: 0,
            maxWidth: 1100,
            px: { xs: 1, sm: 0 },
            mx: 'auto',
            width: '100%',
            pb: { xs: 'calc(var(--app-shell-mobile-bottom-nav-height, 64px) + 10px)', md: 2 },
          }}
        >
          <PageTopBar title="Профиль" sx={{ mb: 0 }} actions={(
            <Stack direction="row" spacing={0.75} alignItems="center">
              <Button component={Link} to="/settings" startIcon={<SettingsOutlinedIcon />} sx={{ minHeight: 40 }}>
                Настройки
              </Button>
              <TourButton placement="header" />
            </Stack>
          )} />
          <Stack spacing={1.1}>
            {blockingErrorNode}
            <ProfileTab user={data.user} dbOptions={data.dbOptions} canAccessMail={data.canAccessMail} />
          </Stack>
        </PageShell>
      </MainLayout>
    );
  } else if (area === 'admin') {
    let adminContent = null;
    if (data.activeSection === 'users' && data.canManageUsers) {
      adminContent = (
        <UsersTab
          currentUserId={data.user?.id}
          isAdmin={data.isAdmin}
          users={data.users}
          sessions={data.sessions}
          dbOptions={data.dbOptions}
          loading={data.usersLoading}
          savingUser={data.savingUser}
          onCreateUser={data.handleCreateUser}
          onUpdateUser={data.handleUpdateUser}
          onDeleteUser={data.handleDeleteUser}
          isVeryWide={data.isVeryWide}
        />
      );
    } else if (data.activeSection === 'departments' && data.canManageDepartments) {
      adminContent = <DepartmentsTab canManageDepartments={data.canManageDepartments} />;
    } else if (data.activeSection === 'references' && data.canManageReferences) {
      adminContent = <ItinventReferencesTab dbOptions={data.dbOptions} />;
    } else if (data.activeSection === 'ad-users') {
      adminContent = <AdUsers embedded />;
    } else if (data.activeSection === 'ai-bots' && data.canManageAiBots) {
      adminContent = (
        <AiBotsAdminSection
          bots={data.aiBotsState}
          loading={data.aiBotsLoading}
          savingBotId={data.savingAiBotId}
          runsByBotId={data.aiBotRunsById}
          onLoadRuns={data.loadAiBotRuns}
          onRefresh={data.loadAiBotsAdmin}
          onCreate={data.handleCreateAiBot}
          onSave={data.handleUpdateAiBot}
          openrouterConfigured={Boolean(data.aiBotsState.some((item) => item?.openrouter_configured || item?.configured))}
          dbOptions={data.dbOptions}
        />
      );
    } else if (data.activeSection === 'feedback') {
      // Раздел уже отфильтрован по право feedback.manage (getAvailableAdminSections).
      adminContent = <FeedbackAdminSection />;
    } else if (data.activeSection === 'hub-desktop') {
      // Section is filtered by scan.tasks (getAvailableAdminSections).
      adminContent = <HubDesktopDeploySection canScanTasks={data.canDeployHubDesktop} />;
    } else if (data.activeSection === 'work-schedules' && data.canManageDlpSchedules) {
      adminContent = <WorkSchedulesAdminSection />;
    } else if (data.activeSection === 'chat-groups' && data.isAdmin) {
      adminContent = <ChatGroupsAdminSection />;
    } else if (data.activeSection === 'my-files' && data.canReadMyFilesAudit) {
      adminContent = <MyFilesAdminTab canManageUsers={data.canManageUsers} />;
    } else if (data.activeSection === 'sessions' && data.canManageSessions) {
      adminContent = (
        <SessionsTab
          sessions={data.sessions}
          loading={data.sessionsLoading}
          cleanupResult={data.cleanupResult}
          cleaning={data.cleaningSessions}
          purging={data.purgingSessions}
          normalizing={data.normalizingSessions}
          onCleanup={data.handleCleanupSessions}
          onPurge={data.handlePurgeInactiveSessions}
          onNormalize={data.handleNormalizeSessionLimit}
          onTerminate={data.handleTerminateSession}
        />
      );
    } else if (data.activeSection === 'system' && data.isAdmin) {
      adminContent = (
        <SystemSettingsSection
          appSettings={data.appSettingsState}
          appSettingsLoading={data.appSettingsLoading}
          savingAppSettings={data.savingAppSettings}
          onSaveAppSettings={data.handleSaveAppSettings}
          envState={data.envState}
          envLoading={data.envLoading}
          savingEnv={data.savingEnv}
          onRefreshEnv={data.loadEnv}
          onSaveEnv={data.handleSaveEnv}
          passwordGroups={data.passwordGroups}
          passwordGroupsLoading={data.passwordGroupsLoading}
          passwordGroupsSaving={data.passwordGroupsSaving}
          onRefreshPasswordGroups={data.loadPasswordGroups}
          onCreatePasswordGroup={data.handleCreatePasswordGroup}
          onUpdatePasswordGroup={data.handleUpdatePasswordGroup}
          onArchivePasswordGroup={data.handleArchivePasswordGroup}
        />
      );
    }

    page = (
      <AccountCategoryLayout
        title="Администрирование"
        description="Пользователи, отделы, интеграции и системные параметры."
        categories={data.adminSections}
        activeKey={data.activeSection}
        basePath="/admin"
        blockingError={blockingErrorNode}
      >
        {adminContent}
      </AccountCategoryLayout>
    );
  } else {
    let settingsContent = null;
    if (data.activeSection === 'appearance') {
      settingsContent = (
        <AppearanceTab
          themeMode={data.themeMode}
          setThemeMode={data.setThemeMode}
          fontFamily={data.fontFamily}
          setFontFamily={data.setFontFamily}
          fontScale={data.fontScale}
          setFontScale={data.setFontScale}
          availableNavigationItems={data.availableNavigationItems}
          mobileBottomNavItems={data.mobileBottomNavItems}
          resolvedMobileNavigationItems={data.resolvedMobileNavigationItems}
          setMobileBottomNavItems={data.setMobileBottomNavItems}
          handleSavePreferences={data.handleSavePreferences}
          saving={data.savingPreferences}
        />
      );
    } else if (data.activeSection === 'ai') {
      settingsContent = <AiAssistantSettingsTab />;
    } else if (data.activeSection === 'notifications') {
      settingsContent = (
        <SectionCard
          title="Уведомления"
          description="Настройки сохраняются для учётной записи и одинаково действуют в браузере и HUB Desktop."
          contentSx={{ p: 0 }}
        >
          <Stack divider={<Divider flexItem />}>
            <NotificationChannelsSettingsCard embedded />
            {mobileApp ? <MobileNativeNotificationsSettingsCard embedded /> : null}
            {!nativeShell && !mobileApp ? <ChatNotificationsSettingsCard embedded /> : null}
            {!mobileApp ? <BrowserNotificationsSettingsCard embedded /> : null}
          </Stack>
        </SectionCard>
      );
    } else if (data.activeSection === 'security') {
      settingsContent = securityContent;
    } else if (data.activeSection === 'app') {
      settingsContent = (
        <Stack spacing={1.25} sx={personalPanelsSx}>
          <Box sx={{
            ...personalGridSx,
            '& .desktop-installer-download--settings': {
              background: 'none', bgcolor: 'background.paper', color: 'text.primary', borderColor: 'divider',
              borderRadius: '14px', boxShadow: 'none', p: 1.25, minHeight: 82, gap: 1,
              '& .desktop-installer-download__icon': { color: 'primary.main', bgcolor: 'action.selected' },
              '& .desktop-installer-download__copy': { flexBasis: '12rem' },
              '& .desktop-installer-download__title': { color: 'text.primary' },
              '& .desktop-installer-download__meta': { color: 'text.secondary', flexBasis: '12rem' },
              '& .desktop-installer-download__button': {
                bgcolor: 'action.selected', color: 'text.primary', borderColor: 'divider', borderRadius: '10px',
                '&:hover': { borderColor: 'primary.main' },
              },
              '& .desktop-installer-download__status--error': { color: 'error.main' },
            },
          }}>
            {mobileApp ? <MobileNativeAppSettingsCard /> : <MobileInstallerDownload variant="settings" />}
            <DesktopInstallerDownload variant="settings" />
          </Box>
          {nativeShell ? <MailDeviceSettingsCard /> : <HubItPwaSettingsCard />}
        </Stack>
      );
    } else if (data.activeSection === 'about') {
      settingsContent = <About mode="embedded" />;
    }

    page = (
      <AccountCategoryLayout
        title="Настройки"
        description="Персональные параметры интерфейса, уведомлений и входа."
        categories={data.personalSections}
        activeKey={data.activeSection}
        basePath="/settings"
        blockingError={blockingErrorNode}
      >
        {settingsContent}
      </AccountCategoryLayout>
    );
  }

  return (
    <>
      {page}
      <Dialog open={data.backupCodesDialogOpen} onClose={() => data.setBackupCodesDialogOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Backup-коды 2FA</DialogTitle>
        <DialogContent dividers>
          <Alert severity="warning" sx={{ mb: 2 }}>
            Сохраните эти коды в безопасном месте. Каждый код одноразовый.
          </Alert>
          <Stack spacing={0.75}>
            {data.backupCodes.map((item) => (
              <Typography key={item} sx={{ fontFamily: 'monospace', fontWeight: 700 }}>
                {item}
              </Typography>
            ))}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button variant="contained" onClick={() => data.setBackupCodesDialogOpen(false)}>
            Закрыть
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export function ProfilePage() {
  return <AccountWorkspace area="profile" />;
}

export function AdminPage() {
  return <AccountWorkspace area="admin" />;
}

export default function Settings() {
  return <AccountWorkspace area="settings" />;
}
