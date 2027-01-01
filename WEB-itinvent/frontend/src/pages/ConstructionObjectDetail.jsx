import ConstructionTasks from '../components/construction/ConstructionTasks';
import { useConstructionTasks } from '../components/construction/useConstructionTasks';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Link as RouterLink, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Chip,
  IconButton,
  LinearProgress,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/material';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import MainLayout from '../components/layout/MainLayout';
import PageShell from '../components/layout/PageShell';
import PageTopBar from '../components/layout/PageTopBar';
import LazyConstructionSettings from '../components/construction/LazyConstructionSettings';
import { ConstructionDirectionCards } from '../components/construction/ConstructionDirectionCards';
import { ConstructionTeamStructure } from '../components/construction/ConstructionTeamPanels';
import {
  OBJECT_PAGE_TABS,
  formatConstructionDate,
  SCROLL_PANE_SX,
  constructionDirectionPath,
  constructionDirectionRequestPath,
  getConstructionErrorMessage,
  isConstructionRequestCancelled,
} from '../components/construction/constructionShared';
import { constructionAPI } from '../api/construction';
import { useAuth } from '../contexts/AuthContext';


const ConstructionWorkCharts = lazy(() => import('../components/construction/ConstructionWorkCharts'));
const AUTO_REFRESH_MS = 5 * 60 * 1000;


export default function ConstructionObjectDetail() {
  const { objectId = '', requestRef = '' } = useParams();
  const { user } = useAuth();
  return <SiteDetail key={JSON.stringify([user?.id, objectId])} objectId={objectId} requestRef={requestRef} />;
}

function SiteDetail({ objectId, requestRef }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hasPermission } = useAuth();
  const canWrite = hasPermission('construction.write');
  const canReadTasks = hasPermission('tasks.read');
  const tabs = OBJECT_PAGE_TABS.filter(([value]) => value !== 'tasks' || canReadTasks);
  const activeTab = tabs.some(([value]) => value === searchParams.get('tab'))
    ? searchParams.get('tab')
    : 'directions';
  const needsStats = activeTab === 'directions' && !requestRef;

  const [object, setObject] = useState(null);
  const [directionStats, setDirectionStats] = useState(null);
  const [statsUnavailable, setStatsUnavailable] = useState(false);
  const [asOf, setAsOf] = useState('');
  const [objectLoading, setObjectLoading] = useState(true);
  const [statsLoading, setStatsLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [objectError, setObjectError] = useState('');
  const [statsError, setStatsError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const objectAbortRef = useRef(null);
  const statsAbortRef = useRef(null);
  const lastSuccessAtRef = useRef(0);
  const refreshRef = useRef(null);

  const loadObject = useCallback(async () => {
    objectAbortRef.current?.abort();
    const controller = new AbortController();
    objectAbortRef.current = controller;
    setObjectLoading(true);
    setObjectError('');
    try {
      const response = await constructionAPI.getObject(objectId, { signal: controller.signal });
      if (controller.signal.aborted || objectAbortRef.current !== controller) return null;
      setObject(response || null);
      lastSuccessAtRef.current = Date.now();
      return response;
    } catch (error) {
      if (!controller.signal.aborted && objectAbortRef.current === controller && !isConstructionRequestCancelled(error)) {
        setObjectError(getConstructionErrorMessage(error, 'Не удалось загрузить карточку площадки'));
      }
      return null;
    } finally {
      if (objectAbortRef.current === controller) setObjectLoading(false);
    }
  }, [objectId]);

  const loadDirectionStats = useCallback(async ({ silent = false, forceRefresh = false } = {}) => {
    statsAbortRef.current?.abort();
    const controller = new AbortController();
    statsAbortRef.current = controller;
    setStatsError('');
    if (silent) setRefreshing(true);
    else setStatsLoading(true);
    try {
      const response = await constructionAPI.getObjectRequests(objectId, {
        view: 'all',
        limit: 1,
        refresh: forceRefresh,
        signal: controller.signal,
      });
      if (controller.signal.aborted || statsAbortRef.current !== controller) return null;
      setDirectionStats(Array.isArray(response?.direction_stats) ? response.direction_stats : []);
      setAsOf(String(response?.as_of || ''));
      setStatsUnavailable(Boolean(response?.truncated));
      if (response?.truncated) setStatsError('Сводка неполная из-за ограничения в 6 000 заявок');
      return response;
    } catch (error) {
      if (!controller.signal.aborted && statsAbortRef.current === controller && !isConstructionRequestCancelled(error)) {
        setStatsError(getConstructionErrorMessage(error, 'Не удалось загрузить счётчики проектов'));
        setStatsUnavailable(true);
        setDirectionStats(null);
      }
      return null;
    } finally {
      if (statsAbortRef.current === controller) {
        setStatsLoading(false);
        setRefreshing(false);
      }
    }
  }, [objectId]);

  useEffect(() => {
    void loadObject();
  }, [loadObject]);

  useEffect(() => {
    if (!needsStats) return undefined;
    void loadDirectionStats();
    return () => statsAbortRef.current?.abort();
  }, [needsStats, loadDirectionStats]);

  useEffect(() => {
    if (!requestRef) return undefined;
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const detail = await constructionAPI.getObjectRequest(objectId, requestRef, { signal: controller.signal });
        const groupRef = String(detail?.group_ref || '').trim();
        if (!cancelled && groupRef) {
          navigate(constructionDirectionRequestPath(objectId, groupRef, requestRef), { replace: true });
        }
      } catch (error) {
        if (!cancelled && !isConstructionRequestCancelled(error)) {
          setObjectError(getConstructionErrorMessage(error, 'Не удалось определить проект заявки'));
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [navigate, objectId, requestRef]);

  const refreshAll = useCallback(async ({ forceRefresh = false } = {}) => {
    if (document.visibilityState !== 'visible') return;
    if (needsStats) {
      // The refreshed 1C snapshot determines which projects belong to this site.
      await loadDirectionStats({ silent: true, forceRefresh });
      if (refreshRef.current !== refreshAll) return;
    }
    await loadObject();
  }, [needsStats, loadDirectionStats, loadObject]);

  useEffect(() => {
    refreshRef.current = refreshAll;
    return () => { refreshRef.current = null; };
  }, [refreshAll]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'visible'
        && Date.now() - lastSuccessAtRef.current >= AUTO_REFRESH_MS
      ) void refreshRef.current?.();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshRef.current?.();
    }, AUTO_REFRESH_MS);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(interval);
      objectAbortRef.current?.abort();
      statsAbortRef.current?.abort();
    };
  }, []);

  const objectName = object?.name
    || (object?.groups || []).map((group) => group.group_name).filter(Boolean).join(' + ')
    || 'Площадка';
  const groups = object?.groups || [];
  const busy = objectLoading || (needsStats && (statsLoading || refreshing));
  const taskFeed = useConstructionTasks(groups, !requestRef && canReadTasks && object?.id === objectId && ['directions', 'tasks'].includes(activeTab));

  return (
    <MainLayout headerMode="integrated" pageTitle={objectName}>
      <PageShell
        fullHeight
        sx={{
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          p: { xs: 1, sm: 2, lg: 2.5 },
          '& .MuiButton-root, & .MuiTab-root': { textTransform: 'none' },
        }}
      >
        <Stack spacing={{ xs: 1, sm: 1.25 }} sx={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <PageTopBar
            testId="construction-object-header-row"
            sx={{ flexShrink: 0, mb: 0 }}
            title={objectLoading && !object ? <Skeleton width={190} height={30} component="span" sx={{ display: 'inline-block' }} /> : objectName}
            tabs={(
              <Tabs
                value={activeTab}
                onChange={(_, value) => setSearchParams(value === 'directions' ? {} : { tab: value }, { replace: true })}
                aria-label="Разделы площадки"
                variant="scrollable"
                allowScrollButtonsMobile
                sx={{ minWidth: 0, maxWidth: '100%', minHeight: 40, '& .MuiTab-root': { minHeight: 40, py: 0.5 } }}
              >
                {tabs.map(([value, label]) => <Tab key={value} value={value} label={label} />)}
              </Tabs>
            )}
            actions={(
              <>
                <Chip size="small" label="1С 3.0" variant="outlined" />
                {object?.managed ? (
                  <Chip size="small" color="success" label="Карточка HUB" sx={{ height: 22 }} />
                ) : null}
                {needsStats && <Typography
                  variant="caption"
                  color="text.secondary"
                  role="status"
                  aria-live="polite"
                  sx={{ display: { xs: 'none', md: 'block' }, whiteSpace: 'nowrap' }}
                >
                  {asOf ? `Обновлено ${formatConstructionDate(asOf, true)}` : objectLoading ? <Skeleton variant="text" width={170} /> : 'Данные ещё не загружены'}
                </Typography>}
                {canWrite && object ? (
                  <Tooltip title={object.managed ? 'Настройки площадки' : 'Настроить команду'}>
                    <IconButton
                      size="small"
                      aria-label={object.managed ? 'Настройки площадки' : 'Настроить команду'}
                      onClick={() => setSettingsOpen(true)}
                      sx={{ width: 36, height: 36 }}
                    >
                      <EditOutlinedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                ) : null}
                <Tooltip title="Обновить">
                  <span>
                    <IconButton
                      size="small"
                      aria-label="Обновить"
                      onClick={() => { taskFeed.refresh(); void refreshAll({ forceRefresh: true }); }}
                      disabled={busy}
                      sx={{ width: 36, height: 36 }}
                    >
                      <RefreshRoundedIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title="К площадкам">
                  <IconButton
                    component={RouterLink}
                    to="/construction"
                    size="small"
                    aria-label="К площадкам"
                    sx={{ width: 36, height: 36 }}
                  >
                    <ArrowBackRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </>
            )}
          />

          {objectError ? <Alert severity="warning" action={<Button disabled={objectLoading} onClick={() => void loadObject()}>Повторить</Button>}>{objectError}</Alert> : null}
          {statsError && needsStats ? (
            <Alert severity="warning">{statsError}. Карточки проектов доступны без счётчиков заявок.</Alert>
          ) : null}
          {busy ? (
            <LinearProgress aria-label={refreshing ? 'Обновление площадки' : 'Загрузка площадки'} />
          ) : null}

          {activeTab === 'overview' ? (
            <Box sx={{ ...SCROLL_PANE_SX, pb: 1 }}>
              {object?.managed ? (
                <Suspense fallback={<LinearProgress aria-label="Загрузка хода работ" />}>
                  <ConstructionWorkCharts objectId={objectId} onOpenWork={(ref) => navigate(`${constructionDirectionPath(objectId, ref)}?tab=work`)} />
                </Suspense>
              )
                : <Alert severity="info" action={canWrite ? <Button onClick={() => setSettingsOpen(true)}>Настроить команду</Button> : undefined}>Настройте команду площадки, чтобы вести план работ по проектам.{!canWrite ? ' Настройку выполняет ответственный с правом управления площадками.' : ''}</Alert>}
            </Box>
          ) : null}
          {activeTab === 'directions' ? (
            <Box
              component="section"
              aria-label="Проекты площадки"
              data-testid="construction-directions-scroll"
              tabIndex={0}
              sx={{ ...SCROLL_PANE_SX, pr: { lg: 0.5 }, pb: 0.5 }}
            >
              <ConstructionDirectionCards
                objectId={objectId}
                groups={groups}
                directionStats={directionStats}
                taskFeed={canReadTasks ? taskFeed : null}
                loading={objectLoading}
                statsUnavailable={statsUnavailable}
              />
            </Box>
          ) : null}

          {activeTab === 'tasks' && !groups.length && !objectLoading && !objectError &&
            <Alert severity="info">В 1С пока нет проектов для постановки задач на этой площадке.</Alert>}
          {activeTab === 'tasks' && groups.length > 0 ? (
            <ConstructionTasks key={objectId} groups={groups} feed={taskFeed} site />
          ) : null}
          {activeTab === 'structure' ? (
            <Box
              component="section"
              aria-label="Структура площадки"
              data-testid="construction-structure-scroll"
              tabIndex={0}
              sx={{ ...SCROLL_PANE_SX, pr: { lg: 0.5 }, pb: 0.5 }}
            >
              <ConstructionTeamStructure
                team={object?.team || []}
                projects={groups}
                history={object?.role_history || []}
                detailed
              />
            </Box>
          ) : null}
        </Stack>
      </PageShell>

      {canWrite ? (
        <LazyConstructionSettings
          open={settingsOpen}
          item={object ? {
            managed_object_id: object.managed ? object.id : undefined,
            object_ref: object.id,
            name: object.name,
            kind: 'project',
            managed: object.managed,
            source_groups: object.groups,
            team: object.team,
          } : null}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            setSettingsOpen(false);
            // Team assignments are stored in HUB and do not change the 1C totals.
            void loadObject();
          }}
        />
      ) : null}
    </MainLayout>
  );
}
