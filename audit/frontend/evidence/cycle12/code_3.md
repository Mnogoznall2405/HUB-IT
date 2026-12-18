
## FE-0085 [Low/Confirmed (код)] После применения SW-обновления соседние вкладки остаются на старом бандле
file: WEB-itinvent/frontend/src/lib/pwaInstall.js | lines: (none)

## FE-0086 [Low/Confirmed (код)] Поздний suppressed-401 всё равно стирает localStorage.user → вкладки расходятся в auth-состоянии
file: WEB-itinvent/frontend/src/api/http.js | lines: (none)

## FE-0087 [Low/Confirmed (код)] SW: фоновая ревалидация runtime-кэша не обёрнута в waitUntil — может не завершиться
file: WEB-itinvent/frontend/public/sw.js | lines: 608-626
--- 603-631
603: 
604:   if (networkResponse && ![502, 503, 504].includes(networkResponse.status)) return networkResponse;
605:   return await cachedResponse() || networkResponse || buildOfflineShellResponse();
606: }
607: 
608: async function handleStaticAssetRequest(request) {
609:   const cache = await caches.open(APP_ASSET_CACHE);
610:   const cachedResponse = await cache.match(request, { ignoreSearch: true });
611:   const networkPromise = fetch(request)
612:     .then(async (response) => {
613:       if (response?.ok) {
614:         await cache.put(request, response.clone());
615:       }
616:       return response;
617:     })
618:     .catch(() => null);
619: 
620:   if (cachedResponse) {
621:     return cachedResponse;
622:   }
623: 
624:   const networkResponse = await networkPromise;
625:   return networkResponse || fetch(request);
626: }
627: 
628: async function trimCacheEntries(cache, limit) {
629:   const maxEntries = Math.max(1, Number(limit || 0));
630:   const keys = await cache.keys();
631:   const overflow = Math.max(0, keys.length - maxEntries);

## FE-0088 [Medium/Confirmed (код)] Scan Center: вкладки не синхронизированы с URL — нет deep-link, ломаны Back/Forward и reload
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 522 (useState overview),2062-2076 (onChange/onNavigate без searchParams)
--- 517-527
517:   const { hasPermission } = useAuth();
518:   const canScanRead = hasPermission('scan.read');
519:   const canScanAck = hasPermission('scan.ack');
520:   const canScanTasks = hasPermission('scan.tasks');
521: 
522:   const [activeSection, setActiveSection] = useState('overview');
523:   const [dashboard, setDashboard] = useState({ totals: {}, daily: [], by_severity: [], by_branch: [], new_hosts: [] });
524:   const [dashboardLoading, setDashboardLoading] = useState(true);
525:   const [reviewItems, setReviewItems] = useState({ items: [], total: 0 });
526:   const [dashboardError, setDashboardError] = useState(false);
527:   const [reviewError, setReviewError] = useState(false);
--- 2057-2081
2057:                 : Number(dashboard?.totals?.incidents_new || 0),
2058:               review: Number(reviewItems.total || 0),
2059:               agents: Number((agentsVisited ? agentTotal : totals.agents_total) || 0),
2060:               hosts: Number(hostsVisited ? hostTotal : 0),
2061:             }}
2062:             onChange={setActiveSection}
2063:           />
2064: 
2065:           <Box component="section" sx={{ flex: '1 1 auto', width: { xs: '100%', lg: 'auto' }, minWidth: 0, maxWidth: '100%' }}>
2066: 
2067:         {activeSection === 'overview' && (
2068:           <>
2069:             {dashboardError && (
2070:               <Alert severity="error" sx={{ mb: 2 }}>Не удалось загрузить сводку сканирования.</Alert>
2071:             )}
2072:             <ScanCenterOverview
2073:               dashboard={dashboard}
2074:               dashboardLoading={dashboardLoading}
2075:               reviewItems={reviewItems}
2076:               onNavigate={setActiveSection}
2077:             />
2078:           </>
2079:         )}
2080: 
2081:         {activeSection === 'incidents' && (

## FE-0089 [Low/Confirmed (код)] Dashboard: ошибка ручного обновления стирает все карточки в empty-state
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 736-745
--- 731-750
731:       // A newer load superseded this one: its result must not overwrite fresher data.
732:       if (requestId !== dashboardRequestRef.current) return;
733: 
734:       if (dashboardResult.status === 'fulfilled') {
735:         setPayload(dashboardResult.value || EMPTY_DASHBOARD);
736:       } else {
737:         if (!silent) {
738:           setPayload(EMPTY_DASHBOARD);
739:           setError(
740:             dashboardResult.reason?.response?.data?.detail
741:             || dashboardResult.reason?.message
742:             || 'Не удалось загрузить главную страницу.',
743:           );
744:         }
745:       }
746:       setCommunicationCounts((current) => ({
747:         chat: chatResult.status === 'fulfilled'
748:           ? Number(chatResult.value?.messages_unread_total || chatResult.value?.unread_total || 0)
749:           : (silent ? current.chat : 0),
750:         mail: mailResult.status === 'fulfilled'

## FE-0090 [Low/Confirmed (код)] Dashboard: ошибка загрузки показана дважды (верхний Alert + warning секции)
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 1046,1537
--- 1041-1051
1041:         <Paper
1042:           data-testid="dashboard-section-attention"
1043:           data-state="error"
1044:           sx={{ p: 1.5, borderRadius: { xs: '13px', sm: '16px' }, boxShadow: 'none' }}
1045:         >
1046:           <Alert severity="warning">Не удалось проверить события, требующие внимания. Повторите загрузку главной страницы.</Alert>
1047:         </Paper>
1048:       );
1049:     }
1050: 
1051:     if (!attentionItems.length) {
--- 1532-1542
1532:                 </Stack>
1533:               ) : null}
1534:             </Stack>
1535:           </Paper>
1536: 
1537:           {error ? <Alert severity="error">{error}</Alert> : null}
1538: 
1539:           {renderAttention()}
1540: 
1541:           <Box
1542:             data-testid="dashboard-sections"

## FE-0091 [Low/Confirmed (код)] Dashboard: ошибка сохранения раскладки невидима за диалогом редактирования
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 998-1008
--- 993-1013
993:     } : null,
994:   ].filter(Boolean), [canCreateTasks, canReadChat, canReadMail]);
995:   const primaryQuickAction = quickActions.find((item) => item.key === 'task');
996:   const secondaryQuickActions = quickActions.filter((item) => item.key !== 'task');
997: 
998:   const handleSaveSections = async (nextSections) => {
999:     setCustomizeSaving(true);
1000:     try {
1001:       await savePreferences({ dashboard_sections: nextSections });
1002:       setCustomizeOpen(false);
1003:     } catch (saveError) {
1004:       setError(saveError?.message || 'Не удалось сохранить настройку главной страницы.');
1005:     } finally {
1006:       setCustomizeSaving(false);
1007:     }
1008:   };
1009: 
1010:   if (announcementId) {
1011:     const params = new URLSearchParams(location.search || '');
1012:     params.set('post', announcementId);
1013:     params.delete('announcement');

## FE-0092 [Low/Confirmed] Dashboard импортирует hubAPI через legacy client.js-баррель (нарушение конвенции api/)
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 50
--- 45-55
45: import MainLayout from '../components/layout/MainLayout';
46: import FeedbackDialog from '../components/feedback/FeedbackDialog';
47: import PageShell from '../components/layout/PageShell';
48: import PageTopBar from '../components/layout/PageTopBar';
49: import AboutHubPromoCard from '../components/about/AboutHubPromoCard';
50: import { hubAPI } from '../api/client';
51: import { chatNotificationsAPI } from '../api/chatNotifications';
52: import { mailNotificationsAPI } from '../api/mailNotifications';
53: import { docflowAPI } from '../api/docflow';
54: import { useAuth } from '../contexts/AuthContext';
55: import {

## FE-0093 [Low/Confirmed (код)] scanSSE-pulse перезапускает эффект активности → лишний getAgentsActivity на каждый SSE-event
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1423-1467
--- 1418-1472
1418:   // single tick, turning the intended TASK_POLL_MS interval into a tight infinite polling loop.
1419:   // A stable, value-based key keeps the effect from restarting unless the actual set of
1420:   // monitored agent ids changes.
1421:   const monitoredAgentIdsKey = monitoredAgentIds.join(',');
1422: 
1423:   useEffect(() => {
1424:     if (monitoredAgentIds.length === 0) return undefined;
1425:     let cancelled = false;
1426: 
1427:     const tick = async () => {
1428:       try {
1429:         const data = await scanAPI.getAgentsActivity(monitoredAgentIds);
1430:         if (cancelled) return;
1431:         const activityByAgent = new Map(
1432:           (Array.isArray(data?.items) ? data.items : []).map((item) => [String(item?.agent_id || '').trim(), item]),
1433:         );
1434:         const nowTs = Math.floor(Date.now() / 1000);
1435:         setAgentRows((prev) => prev.map((row) => {
1436:           const activity = activityByAgent.get(String(row.agent_id || '').trim());
1437:           if (!activity) return row;
1438:           const lastSeenAt = Number(activity.last_seen_at || row.last_seen_at || 0);
1439:           return {
1440:             ...row,
1441:             is_online: Boolean(activity.is_online),
1442:             last_seen_at: lastSeenAt,
1443:             age_seconds: lastSeenAt > 0 ? Math.max(0, nowTs - lastSeenAt) : row.age_seconds,
1444:             active_task: activity.active_task || null,
1445:             last_task: activity.last_task || row.last_task || null,
1446:             queue_size: Number(activity.queue_size || 0),
1447:           };
1448:         }));
1449:         setTrackedTaskAgentIds((prev) => prev.filter((agentId) => {
1450:           const activity = activityByAgent.get(agentId);
1451:           return Boolean(activity && isActiveTask(activity.active_task));
1452:         }));
1453:       } catch (error) {
1454:         if (!cancelled) {
1455:           console.error('Scan activity polling failed', error);
1456:         }
1457:       }
1458:     };
1459: 
1460:     tick();
1461:     const timer = scanSseConnected ? null : window.setInterval(tick, TASK_POLL_MS);
1462:     return () => {
1463:       cancelled = true;
1464:       if (timer) window.clearInterval(timer);
1465:     };
1466:     // eslint-disable-next-line react-hooks/exhaustive-deps
1467:   }, [monitoredAgentIdsKey, scanSseConnected, scanSsePulse]);
1468: 
1469:   const patchHostNewCount = (hostname, delta) => {
1470:     const host = normalizeHost(hostname);
1471:     if (!host || !delta) return;
1472:     setHostRows((prev) => prev.map((row) => (

## FE-0094 [Low/Confirmed (код)] Scan Center: cleanup при unmount абортирует только 3 семейства запросов — остальные завершаются в фоне
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1339-1343
--- 1334-1348
1334:     }
1335:     return undefined;
1336:     // eslint-disable-next-line react-hooks/exhaustive-deps
1337:   }, [hostOverviewOpen, incidentInboxFiltersKey]);
1338: 
1339:   useEffect(() => () => {
1340:     reviewAbortRef.current?.abort();
1341:     agentsAbortRef.current?.abort();
1342:     hostsAbortRef.current?.abort();
1343:   }, []);
1344: 
1345:   useEffect(() => {
1346:     if (!hostDrawerOpen || !selectedHost) return;
1347:     if (hostDrawerTab === 'runs' && !selectedScanRunId) {
1348:       setHostIncidents([]);

## FE-0095 [Low/Confirmed (код)] SharedFolder: download-guard молча глотает ошибку скачивания
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 60,77
--- 55-65
55:       .finally(() => { if (!cancelled) setLoading(false); });
56:     return () => { cancelled = true; };
57:   }, [token]);
58: 
59:   const handleDownload = async (file) => {
60:     if (downloadingId || downloadingAll) return;
61:     setDownloadingId(String(file.id));
62:     setDownloadError('');
63:     try {
64:       const grant = await myFilesAPI.createPublicFolderDownloadGrant(token, file.id);
65:       const url = myFilesAPI.buildDownloadGrantUrl(grant?.download_path);
--- 72-82
72:       setDownloadingId('');
73:     }
74:   };
75: 
76:   const handleDownloadAll = async () => {
77:     if (downloadingId || downloadingAll) return;
78:     setDownloadingAll(true);
79:     setDownloadError('');
80:     try {
81:       const grant = await myFilesAPI.createPublicFolderArchiveGrant(token);
82:       const url = myFilesAPI.buildDownloadGrantUrl(grant?.download_path);

## FE-0096 [Low/Confirmed (код)] SharedFolder: ошибка скачивания мапится в «не удалось связаться» (неверное сообщение)
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 29-36,66-67,84-85
--- 24-41
24: const ACCENT = '#0b70d7';
25: const PANEL_BG = '#ffffff';
26: const PAGE_TOP = '#f4f7fb';
27: const PAGE_BOTTOM = '#e8eef5';
28: 
29: const resolveError = (error) => {
30:   if (Number(error?.response?.status) === 429) {
31:     return 'Слишком много запросов. Попробуйте через несколько минут.';
32:   }
33:   const status = Number(error?.response?.status || 0);
34:   if (!status || status >= 500) return 'Не удалось связаться с сервером. Повторите попытку позже.';
35:   return 'Папка недоступна — ссылка отключена или срок хранения истёк.';
36: };
37: 
38: export default function SharedFolder() {
39:   const { token = '' } = useParams();
40:   const [payload, setPayload] = useState(null);
41:   const [loading, setLoading] = useState(true);
--- 61-72
61:     setDownloadingId(String(file.id));
62:     setDownloadError('');
63:     try {
64:       const grant = await myFilesAPI.createPublicFolderDownloadGrant(token, file.id);
65:       const url = myFilesAPI.buildDownloadGrantUrl(grant?.download_path);
66:       if (!url || !myFilesAPI.triggerNativeDownload(url)) {
67:         throw new Error('download failed');
68:       }
69:     } catch (requestError) {
70:       setDownloadError(resolveError(requestError));
71:     } finally {
72:       setDownloadingId('');
--- 79-90
79:     setDownloadError('');
80:     try {
81:       const grant = await myFilesAPI.createPublicFolderArchiveGrant(token);
82:       const url = myFilesAPI.buildDownloadGrantUrl(grant?.download_path);
83:       if (!url || !myFilesAPI.triggerNativeDownload(url)) {
84:         throw new Error('download failed');
85:       }
86:     } catch (requestError) {
87:       setDownloadError(resolveError(requestError));
88:     } finally {
89:       setDownloadingAll(false);
90:     }

## FE-0097 [Low/Confirmed (код)] SharedFolder: состояние ошибки без кнопки повтора
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 137-139
--- 132-144
132:             <CircularProgress size={24} />
133:             <Typography sx={{ color: MUTED }}>Загрузка…</Typography>
134:           </Stack>
135:         ) : null}
136: 
137:         {!loading && loadError ? (
138:           <Alert severity="warning" sx={{ maxWidth: 520, mx: 'auto' }}>{loadError}</Alert>
139:         ) : null}
140: 
141:         {!loading && !loadError && payload ? (
142:           <Paper
143:             elevation={0}
144:             sx={{

## FE-0098 [Low/Suspected] SharedFolder: полный список файлов рендерится без ограничений (лимит сервера неизвестен)
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 93,207
--- 88-98
88:     } finally {
89:       setDownloadingAll(false);
90:     }
91:   };
92: 
93:   const items = Array.isArray(payload?.items) ? payload.items : [];
94: 
95:   return (
96:     <Box
97:       data-testid="shared-folder-page"
98:       sx={{
--- 202-212
202:             {items.length === 0 ? (
203:               <Typography align="center" sx={{ color: MUTED, py: 5 }}>
204:                 Папка пуста.
205:               </Typography>
206:             ) : (
207:               items.map((file) => (
208:                 <Stack
209:                   key={file.id}
210:                   direction="row"
211:                   spacing={1.25}
212:                   alignItems="center"

## FE-0099 [Low/Confirmed (код)] Почта: двойной GET /mail/bootstrap на свежей вкладке (scope pending → resolved → повторная выборка)
file: WEB-itinvent/frontend/src/pages/Mail.jsx | lines: (none)

## FE-0100 [Medium/Confirmed (код)] Почта: ссылки без target уводят внешний сайт ВНУТРИ sandbox-iframe чтения
file: WEB-itinvent/frontend/src/components/mail/mailHtmlContent.js | lines: (none)

## FE-0101 [Low/Confirmed (код)] Почта: превью вложения без индикатора загрузки; повторный клик молча проглатывается; abort нет
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: 237-252,373-394
--- 232-257
232:         console.warn('Mail attachment download skipped because request context is incomplete', contextError.attachment);
233:       }
234:       reportError(contextError.message);
235:       return;
236:     }
237:     const downloadKey = buildAttachmentDownloadKey({ messageId, attachmentRef, mailboxId });
238:     if (attachmentDownloadInFlightRef.current.has(downloadKey)) return;
239:     attachmentDownloadInFlightRef.current.add(downloadKey);
240:     try {
241:       const response = await mailAPI.downloadAttachment(messageId, attachmentRef, { mailboxId });
242:       const { blob, filename } = buildAttachmentBlobPayload({ response, attachment });
243:       downloadBlobFileImpl(blob, filename, { preferOpenFallback: true });
244:     } catch (requestError) {
245:       const errorDetail = await getMailErrorDetailAsync?.(requestError, '\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u0441\u043a\u0430\u0447\u0430\u0442\u044c \u0432\u043b\u043e\u0436\u0435\u043d\u0438\u0435.');
246:       if (!(await maybeHandleCredentials(requestError, errorDetail))) {
247:         reportError(errorDetail);
248:       }
249:     } finally {
250:       attachmentDownloadInFlightRef.current.delete(downloadKey);
251:     }
252:   }, [downloadBlobFileImpl, getMailErrorDetailAsync, mailAPI, maybeHandleCredentials, reportError, resolveAttachmentRequestContext]);
253: 
254:   const openAttachmentPreview = useCallback(async (messageOrId, attachment, fallbackMessage = null) => {
255:     const generation = ++previewGenerationRef.current;
256:     const isCurrentPreview = () => previewMountedRef.current && previewGenerationRef.current === generation;
257:     const { messageId, attachmentRef, mailboxId } = resolveAttachmentRequestContext(
--- 368-399
368:         }
369:       }
370:       return;
371:     }
372: 
373:     try {
374:       const response = await fetchAttachmentBlob(messageOrId, attachment, fallbackMessage);
375:       const previewState = await buildAttachmentPreviewState({
376:         response,
377:         attachment,
378:         createObjectUrl: typeof window.URL?.createObjectURL === 'function'
379:           ? window.URL.createObjectURL.bind(window.URL)
380:           : undefined,
381:       });
382:       if (!isCurrentPreview()) {
383:         if (previewState?.objectUrl?.startsWith?.('blob:')) {
384:           window.URL?.revokeObjectURL?.(previewState.objectUrl);
385:         }
386:         return;
387:       }
388:       setAttachmentPreview({ ...previewState, downloadContext });
389:     } catch (requestError) {
390:       const errorDetail = await getMailErrorDetailAsync?.(requestError, '\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043e\u0442\u043a\u0440\u044b\u0442\u044c \u0432\u043b\u043e\u0436\u0435\u043d\u0438\u0435.');
391:       if (!(await maybeHandleCredentials(requestError, errorDetail)) && isCurrentPreview()) {
392:         reportError(errorDetail);
393:       }
394:     }
395:   }, [
396:     downloadAttachmentFile,
397:     fetchAttachmentBlob,
398:     getMailErrorDetailAsync,
399:     mailAPI,

## FE-0102 [Low/Confirmed (код)] Почта: optimistic-откат mark-read опирается только на refetch — при его сбое счётчики расходятся
file: WEB-itinvent/frontend/src/components/mail/useMailReadMutations.js | lines: (none)

## FE-0103 [Low/Confirmed (код)] Почта: «Сохранить черновик?» спрашивается даже при синхронизированном состоянии → дубль upsert
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 484-561,641-677
--- 479-566
479:     };
480:     window.addEventListener('storage', onStorage);
481:     return () => window.removeEventListener('storage', onStorage);
482:   }, [composeDraftKey, patchComposeState, resolveComposeMailboxId]);
483: 
484:   const flushComposeDraft = useCallback(({ includeFiles = false, forceCreate = false } = {}) => {
485:     if (draftSaveAbortedRef.current) return Promise.resolve(null);
486:     draftSaveQueuedRef.current = true;
487:     if (includeFiles) draftSaveIncludeFilesRef.current = true;
488:     if (forceCreate) draftSaveForceCreateRef.current = true;
489:     if (draftSaveInFlightRef.current) return draftSaveInFlightRef.current;
490: 
491:     const drainDraftSaveQueue = async () => {
492:       let lastResult = null;
493:       while (draftSaveQueuedRef.current && !draftSaveAbortedRef.current) {
494:         const shouldIncludeFiles = draftSaveIncludeFilesRef.current;
495:         const shouldForceCreate = draftSaveForceCreateRef.current;
496:         draftSaveQueuedRef.current = false;
497:         draftSaveIncludeFilesRef.current = false;
498:         draftSaveForceCreateRef.current = false;
499:         const state = composeStateRef.current;
500:         if (!shouldForceCreate && !composeStateHasContent(state) && !state.composeDraftId) continue;
501:         const referencedInlineFiles = shouldIncludeFiles ? getReferencedInlineFiles(state) : [];
502: 
503:         patchComposeState({ draftSyncState: 'saving' });
504:         try {
505:           const data = await mailAPI.saveDraftMultipart({
506:             fromMailboxId: resolveComposeMailboxId(state.composeFromMailboxId),
507:             draftId: state.composeDraftId,
508:             composeMode: state.composeMode,
509:             to: toRecipientEmails(state.composeToValues),
510:             cc: toRecipientEmails(state.composeCcValues),
511:             bcc: toRecipientEmails(state.composeBccValues),
512:             subject: String(state.composeSubject || ''),
513:             body: getPortableComposeBody(state),
514:             isHtml: true,
515:             replyToMessageId: state.composeReplyToMessageId,
516:             forwardMessageId: state.composeForwardMessageId,
517:             retainExistingAttachments: getRetainedAttachmentTokens(state),
518:             files: shouldIncludeFiles ? state.composeFiles : [],
519:             inlineFiles: referencedInlineFiles.map((item) => item.file),
520:             inlineContentIds: referencedInlineFiles.map((item) => item.contentId),
521:           });
522:           // Uploaded inline files leave the state below; their blob URLs would
523:           // otherwise sit in inlinePreviewUrlsRef until the composer unmounts.
524:           const uploadedInlinePreviewUrls = shouldIncludeFiles
525:             ? state.composeInlineFiles.map((item) => item?.previewUrl).filter(Boolean)
526:             : [];
527:           patchComposeState((current) => ({
528:             composeDraftId: String(data?.draft_id || current.composeDraftId || ''),
529:             composeDraftAttachments: Array.isArray(data?.attachments) ? data.attachments : current.composeDraftAttachments,
530:             composeFiles: shouldIncludeFiles
531:               ? current.composeFiles.filter((file) => !state.composeFiles.includes(file))
532:               : current.composeFiles,
533:             composeInlineFiles: shouldIncludeFiles
534:               ? current.composeInlineFiles.filter((item) => !state.composeInlineFiles.includes(item))
535:               : current.composeInlineFiles,
536:             draftSavedAt: String(data?.saved_at || new Date().toISOString()),
537:             draftSyncState: 'synced',
538:           }));
539:           releaseInlinePreviewUrls(uploadedInlinePreviewUrls);
540:           clearStoredComposeDraft();
541:           lastResult = data;
542:         } catch (requestError) {
543:           draftSaveQueuedRef.current = false;
544:           draftSaveIncludeFilesRef.current = false;
545:           draftSaveForceCreateRef.current = false;
546:           persistLocalComposeDraft(composeStateRef.current);
547:           patchComposeState({ draftSyncState: 'local_only' });
548:           throw requestError;
549:         }
550:       }
551:       return lastResult;
552:     };
553: 
554:     const pending = drainDraftSaveQueue().finally(() => {
555:       if (draftSaveInFlightRef.current === pending) {
556:         draftSaveInFlightRef.current = null;
557:       }
558:     });
559:     draftSaveInFlightRef.current = pending;
560:     return pending;
561:   }, [clearStoredComposeDraft, patchComposeState, persistLocalComposeDraft, releaseInlinePreviewUrls, resolveComposeMailboxId]);
562: 
563:   const discardComposeDraft = useCallback(async (state) => {
564:     if (state?.composeDraftId) {
565:       try {
566:         await mailAPI.deleteDraft(state.composeDraftId, { mailboxId: resolveComposeMailboxId(state.composeFromMailboxId) });
--- 636-682
636:     }
637:     if (closeFlowLockRef.current) return;
638: 
639:     flushPendingComposeState();
640:     const state = composeStateRef.current;
641:     if (!composeStateHasContent(state) && state.composeDraftId) {
642:       draftSaveAbortedRef.current = true;
643:       draftSaveQueuedRef.current = false;
644:       if (draftSaveInFlightRef.current) {
645:         try { await draftSaveInFlightRef.current; } catch { /* не мешает удалению */ }
646:       }
647:       await discardComposeDraft(composeStateRef.current);
648:       finishCloseCompose();
649:       return;
650:     }
651:     if (!composeStateHasContent(state)) {
652:       finishCloseCompose();
653:       return;
654:     }
655:     if (switchingAway) {
656:       closeFlowLockRef.current = true;
657:       try {
658:         await flushComposeDraft({ includeFiles: true });
659:         await notifyDraftSaved();
660:         finishCloseCompose();
661:       } catch (requestError) {
662:         pendingAfterCloseRef.current = null;
663:         onComposeWarning?.({
664:           id: 'draft_save_failed',
665:           severity: 'warning',
666:           title: 'Черновик не сохранён',
667:           message: getMailErrorDetail?.(
668:             requestError,
669:             'Не удалось сохранить письмо в черновики. Композер оставлен открытым.',
670:           ) || 'Не удалось сохранить письмо в черновики. Композер оставлен открытым.',
671:         });
672:       } finally {
673:         closeFlowLockRef.current = false;
674:       }
675:       return;
676:     }
677:     setCloseDraftPromptOpen(true);
678:   }, [
679:     discardComposeDraft,
680:     finishCloseCompose,
681:     flushComposeDraft,
682:     flushPendingComposeState,

## FE-0104 [Low/Confirmed (код)] Почта: черновик быстрого ответа теряется при переключении писем
file: WEB-itinvent/frontend/src/components/mail/MailQuickReplyDraftField.jsx | lines: (none)

## FE-0105 [Low/Confirmed (код)] Почта: автосохранение черновика multipart без AbortSignal и индикации прогресса
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 505-521
--- 500-526
500:         if (!shouldForceCreate && !composeStateHasContent(state) && !state.composeDraftId) continue;
501:         const referencedInlineFiles = shouldIncludeFiles ? getReferencedInlineFiles(state) : [];
502: 
503:         patchComposeState({ draftSyncState: 'saving' });
504:         try {
505:           const data = await mailAPI.saveDraftMultipart({
506:             fromMailboxId: resolveComposeMailboxId(state.composeFromMailboxId),
507:             draftId: state.composeDraftId,
508:             composeMode: state.composeMode,
509:             to: toRecipientEmails(state.composeToValues),
510:             cc: toRecipientEmails(state.composeCcValues),
511:             bcc: toRecipientEmails(state.composeBccValues),
512:             subject: String(state.composeSubject || ''),
513:             body: getPortableComposeBody(state),
514:             isHtml: true,
515:             replyToMessageId: state.composeReplyToMessageId,
516:             forwardMessageId: state.composeForwardMessageId,
517:             retainExistingAttachments: getRetainedAttachmentTokens(state),
518:             files: shouldIncludeFiles ? state.composeFiles : [],
519:             inlineFiles: referencedInlineFiles.map((item) => item.file),
520:             inlineContentIds: referencedInlineFiles.map((item) => item.contentId),
521:           });
522:           // Uploaded inline files leave the state below; their blob URLs would
523:           // otherwise sit in inlinePreviewUrlsRef until the composer unmounts.
524:           const uploadedInlinePreviewUrls = shouldIncludeFiles
525:             ? state.composeInlineFiles.map((item) => item?.previewUrl).filter(Boolean)
526:             : [];

## FE-0106 [Medium/Suspected (опровергнуто перепроверкой)] /my-files/edit/:fileId без hubBare: портальный хром + рабочая область 100dvh уходит под фолд
file: WEB-itinvent/frontend/src/App.jsx | lines: (none)

## FE-0107 [Medium/Confirmed (код)] Повторный ?compare= молча игнорируется для уже открытого документа
file: WEB-itinvent/frontend/src/components/myFiles/MyFilesEditorWorkspace.jsx | lines: (none)

## FE-0108 [Medium/Confirmed (код)] Desktop: isValidWorkspaceEditorRoute отклоняет ?compare= → деградация до in-window диалога
file: WEB-itinvent/frontend/src/lib/desktopBridge.js | lines: (none)

## FE-0109 [Medium/Confirmed (код)] Desktop: нативная лента вкладок отклоняется целиком при >16 документов или заголовке >128 символов
file: WEB-itinvent/frontend/src/lib/desktopBridge.js | lines: (none)

## FE-0110 [Medium/Suspected] Закрытие редактора может зависнуть, если iframe DocSpace упал — editor.requestClose() не отвечает
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 436-440
--- 431-445
431:       },
432:       reopen: () => {
433:         if (hadChanges || dirty) setDiscardAction('reopen');
434:         else setRestart((value) => value + 1);
435:       },
436:       close: () => {
437:         if (editor && frameReady && typeof editor.requestClose === 'function') editor.requestClose();
438:         else if (dirty) setDiscardAction('close');
439:         else callbacks.current.onRequestClose?.();
440:       },
441:     };
442:     void request('initial');
443:     return () => {
444:       disposed = true;
445:       controller?.abort();

## FE-0111 [Medium/Suspected] Восстановление версии при открытом редакторе — живой сеанс может перезаписать восстановленную версию
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesVersionHistory.jsx | lines: (none)

## FE-0112 [Low/Confirmed (код)] Устаревший DocsAPI SDK переиспользуется при смене settings.public_path
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 22-24,259
--- 17-29
17:     try { rememberedPublicPath = String(sessionStorage.getItem(OFFICE_PUBLIC_PATH_KEY) || '').trim(); } catch { /* Storage can be disabled. */ }
18:   }
19:   return rememberedPublicPath;
20: };
21: let nextTimingId = 0;
22: export const loadDocsApi = (publicPath) => {
23:   if (window.DocsAPI?.DocEditor) return Promise.resolve();
24:   const src = `${publicPath}/web-apps/apps/api/documents/api.js`;
25:   if (!docsApiLoads.has(src)) {
26:     docsApiLoads.set(src, new Promise((resolve, reject) => {
27:       const script = document.createElement('script');
28:       let timer;
29:       const fail = () => {
--- 254-264
254:           const newUser = String(config?.editorConfig?.user?.id ?? '');
255:           if (!newUser || newUser !== oldUser || (accountKey && newUser !== accountKey)) {
256:             block('Учётная запись изменилась. Откройте документ заново под нужным пользователем.');
257:             return;
258:           }
259:           if (publicPath !== currentPublicPath || config?.documentType !== currentConfig?.documentType) {
260:             block('Параметры документа изменились. Откройте его заново.');
261:             return;
262:           }
263:           if (typeof config?.document?.key !== 'string' || !config.document.key || typeof config?.token !== 'string' || !config.token) {
264:             block('HUB не передал полную конфигурацию документа. Автоматическое обновление остановлено; текущее окно сохранено.');

## FE-0113 [Low/Confirmed (код)] officeUiTheme зафиксирован на mount на весь сеанс — смена темы во время редактирования не применяется
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 69,459
--- 64-74
64: };
65: 
66: /** Retain the live editor; refresh its signed config only when the SDK requests a new version. */
67: export default function useMyFilesEditorSession({ fileId, initialCompare = '', onConfig, onError, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings }) {
68:   const auth = useContext(AuthContext);
69:   const officeUiTheme = useTheme().palette.mode === 'dark' ? 'theme-dark' : 'theme-light';
70:   const accountKey = String(auth?.user?.id ?? auth?.user?.username ?? '');
71:   const hostRef = useRef(null);
72:   const actions = useRef({});
73:   const callbacks = useRef({});
74:   callbacks.current = { onConfig, onError, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings };
--- 454-464
454:       document.removeEventListener('visibilitychange', visible);
455:       document.removeEventListener('visibilitychange', hidden);
456:       actions.current = {};
457:       try { editor?.destroyEditor?.(); } catch { /* the frame may already be removed */ }
458:     };
459:   }, [fileId, accountKey, restart]);
460: 
461:   const requestClose = useCallback(() => actions.current.close?.(), []);
462:   const retry = useCallback(() => actions.current.retry?.(), []);
463:   const reopen = useCallback(() => actions.current.reopen?.(), []);
464:   const setSharingSettings = useCallback(settings => actions.current.sharingSettings?.(settings), []);

## FE-0114 [Low/Confirmed (код)] Почтовый office-просмотр не передаёт ui_theme — превью игнорирует тёмную тему
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)

## FE-0115 [Low/Confirmed (код)] Синхронный revokeObjectURL сразу после click — хрупко на iOS Safari (5 мест)
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)

## FE-0116 [Low/Confirmed (код)] block() не снимает readyTimer → устаревшее предупреждение «редактор грузится долго»
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 147-152
--- 142-157
142:     setDiscardAction(null);
143: 
144:     const denyEditing = () => {
145:       try { editor?.denyEditingRights?.('Права доступа к документу изменились.'); } catch { /* retain the document */ }
146:     };
147:     const block = (message) => {
148:       terminal = true;
149:       clearTimeout(retryTimer);
150:       denyEditing();
151:       update({ phase: 'blocked', busy: false, message });
152:     };
153:     const schedule = (kind, delay) => {
154:       if (disposed || terminal || retryTimer !== null) return;
155:       retryTimer = setTimeout(() => {
156:         retryTimer = null;
157:         void request(kind);

## FE-0117 [Low/Confirmed (код)] Почтовый office-view: цепочка fetch без AbortSignal (контроллер страницы абортит, путь почты — нет)
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)

## FE-0118 [Low/Confirmed (код)] MyFilesVersionHistory: async-действия без защиты от unmount
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesVersionHistory.jsx | lines: 107-135
--- 102-140
102:     const controller = new AbortController();
103:     void load(controller.signal);
104:     return () => controller.abort();
105:   }, [load, refreshKey]);
106: 
107:   const download = async (version) => {
108:     setBusyId(version.id);
109:     setError('');
110:     try {
111:       const response = await myFilesOfficeAPI.downloadVersion(fileId, version.id);
112:       saveBlob(
113:         response.data,
114:         fileNameFromDisposition(response.headers?.['content-disposition'], `${fileName} (версия ${version.version_no})`),
115:       );
116:     } catch (err) {
117:       setError(errorMessage(err, 'Не удалось скачать версию'));
118:     } finally {
119:       setBusyId('');
120:     }
121:   };
122: 
123:   const restore = async (version) => {
124:     setBusyId(version.id);
125:     setError('');
126:     try {
127:       await myFilesOfficeAPI.restoreVersion(fileId, version.id);
128:       onRestored?.(version);
129:       await load();
130:     } catch (err) {
131:       setError(errorMessage(err, 'Не удалось вернуть версию'));
132:     } finally {
133:       setBusyId('');
134:     }
135:   };
136: 
137:   // A server without authors still answers with who retired each version: fall back to that.
138:   const rows = useMemo(() => {
139:     const list = [];
140:     if (current || items.length > 0) {

## FE-0119 [Low/Confirmed (код)] Начальный конфиг редактора не валидирует key/token (путь refresh — валидирует)
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 263-266 vs 311-335
--- 258-271
258:           }
259:           if (publicPath !== currentPublicPath || config?.documentType !== currentConfig?.documentType) {
260:             block('Параметры документа изменились. Откройте его заново.');
261:             return;
262:           }
263:           if (typeof config?.document?.key !== 'string' || !config.document.key || typeof config?.token !== 'string' || !config.token) {
264:             block('HUB не передал полную конфигурацию документа. Автоматическое обновление остановлено; текущее окно сохранено.');
265:             return;
266:           }
267:           const oldRights = currentConfig.document.permissions || {};
268:           const newRights = config.document.permissions || {};
269:           const lostWriteAccess = (oldRights.edit === true && newRights.edit !== true)
270:             || (oldRights.comment === true && newRights.comment !== true);
271:           if (lostWriteAccess) {
--- 306-340
306:         }
307:         const sdkStartedAt = performance.now();
308:         await loadDocsApi(publicPath);
309:         if (disposed || !hostRef.current) return;
310:         measure('sdk', sdkStartedAt);
311:         currentConfig = config;
312:         currentPublicPath = publicPath;
313:         update({ docType: String(config?.documentType || '') });
314:         const target = document.createElement('div');
315:         target.id = `office-editor-${fileId}`;
316:         hostRef.current.replaceChildren(target);
317:         callbacks.current.onConfig?.(config, capabilities);
318:         try {
319:           editorStartedAt = performance.now();
320:           editor = new window.DocsAPI.DocEditor(target.id, { ...config, width: '100%', height: '100%', events: {
321:             ...events,
322:             ...(capabilities.canViewHistory ? { onRequestHistory: () => { if (!disposed && !terminal) callbacks.current.onRequestHistory?.(); } } : {}),
323:             ...(capabilities.canRename && permissions.current.rename ? { onRequestRename: event => {
324:               if (!disposed && !terminal && currentCapabilities.canRename && permissions.current.rename && typeof event?.data === 'string') callbacks.current.onRequestRename?.(event.data);
325:             } } : {}),
326:             ...(capabilities.canManageAccess && permissions.current.share ? { onRequestSharingSettings: () => {
327:               if (!disposed && !terminal && currentCapabilities.canManageAccess && permissions.current.share) callbacks.current.onRequestSharingSettings?.();
328:             } } : {}),
329:           } });
330:         } catch {
331:           terminal = true;
332:           update({ phase: 'error', frameReady: true, message: 'Не удалось открыть документ в редакторе. Попробуйте открыть его заново.' });
333:           return;
334:         }
335:         update({ hasEditor: true, ...(terminal ? {} : { message: '' }) });
336:         if (checkpointMs > 0 && checkpointTimer === null) checkpointTimer = setInterval(checkpoint, checkpointMs);
337:         // Co-editors poll feeds the floating chip: shared sessions reach every open document type.
338:         if (supportsPresence(config) && presenceTimer === null) {
339:           presenceTimer = setInterval(pollPresence, 30000);
340:         }

## FE-0120 [Info/Confirmed] Мёртвый код: MailOfficeAttachmentInlinePreview + buildOfficeInlinePreviewState не используются
file: WEB-itinvent/frontend/src/components/mail/MailOfficeAttachmentInlinePreview.jsx | lines: (none)

## FE-0121 [Low/Confirmed (код)] History-view: проверка аккаунта строже, чем у сессии — user без id всегда «invalid»
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesOfficeHistoryView.jsx | lines: 13,82
--- 8-18
8: const messageOf = error => typeof error?.response?.data?.detail === 'string' ? error.response.data.detail : 'История временно недоступна. Повторите загрузку.';
9: 
10: /** A separate read-only SDK instance leaves the live editor and its unsent changes intact. */
11: export default function MyFilesOfficeHistoryView({ fileId, fileName, onClose, active = true }) {
12:   const auth = useContext(AuthContext);
13:   const accountKey = String(auth?.user?.id ?? '');
14:   const hostRef = useRef(null);
15:   const callbacks = useRef({ onClose });
16:   callbacks.current = { onClose, active };
17:   const [retry, setRetry] = useState(0);
18:   const [loading, setLoading] = useState(true);
--- 77-87
77:       try {
78:         const payload = await request(signal => myFilesOfficeAPI.getHistoryConfig(fileId, { signal }));
79:         if (disposed) return;
80:         const config = payload?.config;
81:         if (!config?.token || config?.editorConfig?.mode !== 'view' || config?.document?.permissions?.edit !== false
82:           || String(config?.editorConfig?.user?.id ?? '') !== accountKey) throw new Error('Invalid history configuration');
83:         rememberOfficePublicPath(payload.public_path);
84:         await loadDocsApi(payload.public_path);
85:         if (disposed || !hostRef.current) return;
86:         const target = document.createElement('div');
87:         target.id = `office-history-${fileId}`;

## FE-0122 [Info/Confirmed (код)] Deep-link ?edit= обходит проверки preferredWindow/opening
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 365-372
--- 360-377
360:     if (searchParams.get('shared') !== '1') return;
361:     setSearchParams({ view: 'shared' }, { replace: true });
362:   }, [searchParams, setSearchParams]);
363: 
364:   // Link for collaborators (?edit=<file id>): open the editor once and drop the parameter.
365:   useEffect(() => {
366:     const fileId = String(searchParams.get('edit') || '');
367:     if (!fileId || !officeStatus.enabled) return;
368:     setOfficeEditorFile({ id: fileId });
369:     const next = new URLSearchParams(searchParams);
370:     next.delete('edit');
371:     setSearchParams(next, { replace: true });
372:   }, [officeStatus.enabled, searchParams, setSearchParams]);
373: 
374:   const isOfficeEditable = useCallback((item) => {
375:     if (!officeStatus.enabled || !item) return false;
376:     if (!READY_STATUSES.has(String(item.status || '').toLowerCase())) return false;
377:     const name = String(getMyFileName(item) || '').toLowerCase();

## FE-0123 [Medium/Confirmed (код)] MyFiles: drop файлов на строку папки во время активной загрузки запускает параллельную очередь
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: (none)

## FE-0124 [Low/Suspected] MyFiles: выделение не сбрасывается при смене библиотеки — действия применяются к невидимым файлам
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 1097-1099,1153-1155
--- 1092-1104
1092:     return allFolders.filter((folder) => !excluded.has(String(folder.id)));
1093:   }, [allFolders, moveDialog.id, moveDialog.kind, selectedKeys]);
1094: 
1095:   const clearSelection = useCallback(() => setSelectedKeys(new Set()), []);
1096: 
1097:   useEffect(() => {
1098:     clearSelection();
1099:   }, [currentFolderId, viewParam, searchQuery, typeFilter, dateFilter, clearSelection]);
1100: 
1101:   const toggleSelected = useCallback((key) => {
1102:     setSelectedKeys((current) => {
1103:       const next = new Set(current);
1104:       if (next.has(key)) next.delete(key);
--- 1148-1160
1148: 
1149:   // Progressive render: folders with hundreds of files mount in chunks instead
1150:   // of one 500-row DOM pass. Rows already carry content-visibility; the cap
1151:   // keeps React mount/reconcile cost bounded too.
1152:   const [renderLimit, setRenderLimit] = useState(MY_FILES_RENDER_CHUNK);
1153:   useEffect(() => {
1154:     setRenderLimit(MY_FILES_RENDER_CHUNK);
1155:   }, [currentFolderId, isSpecialView, searchQuery, sortField, sortDir, typeFilter, dateFilter]);
1156:   const renderedItems = useMemo(
1157:     () => visibleItems.slice(0, renderLimit),
1158:     [renderLimit, visibleItems],
1159:   );
1160:   const hiddenItemsCount = Math.max(0, visibleItems.length - renderedItems.length);

## FE-0125 [Low/Suspected] MyFiles: deep-link на удалённую/чужую папку — только тост; ?folder= остаётся → повторные ошибки
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 320-322
--- 315-327
315:           if (!quotaPayload) return null;
316:           if (prev && Object.keys(quotaPayload).every((key) => prev[key] === quotaPayload[key])) return prev;
317:           return quotaPayload;
318:         });
319:       }
320:     } catch (error) {
321:       if (!isCurrent()) return;
322:       notifyApiError(error, 'Не удалось загрузить список файлов.', { dedupeMode: 'recent' });
323:     } finally {
324:       activeLoadsRef.current -= 1;
325:       if (isCurrent()) {
326:         setLoading(false);
327:         setRefreshing(false);