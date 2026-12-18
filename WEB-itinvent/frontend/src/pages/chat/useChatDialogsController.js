import { useEffect, useMemo } from 'react';

let dialogsModule;
let retryChunk;
let retryAttempt = 0;

async function importDialogs() {
  // Chromium remembers failed module URLs. Retry only the exact hashed sibling
  // emitted by Vite, never an arbitrary URL taken from an error message.
  if (retryChunk) return import(/* @vite-ignore */ `${retryChunk}?retry=${++retryAttempt}`);
  const rememberChunk = (event) => {
    const message = String(event.payload?.message || '');
    const file = message.match(/\/(ChatPageDialogsSection-[\w-]+\.js)$/)?.[1];
    if (!file) return;
    const sibling = new URL(file, import.meta.url).href;
    if (message.endsWith(` ${sibling}`)) retryChunk = sibling;
  };
  globalThis.window?.addEventListener('vite:preloadError', rememberChunk);
  try {
    return await import('./ChatPageDialogsSection');
  } finally {
    globalThis.window?.removeEventListener('vite:preloadError', rememberChunk);
  }
}

export function loadChatDialogsModule() {
  if (!dialogsModule) {
    dialogsModule = importDialogs().then((module) => {
      // A prevented vite:preloadError may resolve to undefined rather than reject.
      if (!module?.default || !module.ChatDialogs) throw new Error('Chat dialogs unavailable');
      return { default: module.ChatDialogs, Section: module.default };
    });
    // Older menu handlers prefetch with `void`. Handle the rejection here, but
    // return the original promise so the mounted surface can offer a retry.
    dialogsModule.catch(() => { dialogsModule = undefined; });
  }
  return dialogsModule;
}

export const loadChatDialogsSection = () => loadChatDialogsModule().then(({ Section }) => ({ default: Section }));

export function computeShouldRenderChatDialogs({
  threadMenuAnchor,
  messageMenuAnchor,
  composerMenuAnchor,
  emojiAnchorEl,
  shareOpen,
  forwardOpen,
  fileDialogOpen,
  attachmentPreview,
  documentPreview,
  messageReadsOpen,
  searchOpen,
  structuredDialog,
  isMobile,
  infoOpen,
} = {}) {
  return Boolean(
    threadMenuAnchor
    || messageMenuAnchor
    || composerMenuAnchor
    || emojiAnchorEl
    || shareOpen
    || forwardOpen
    || fileDialogOpen
    || attachmentPreview
    || documentPreview
    || messageReadsOpen
    || searchOpen
    || structuredDialog
    || (isMobile && infoOpen),
  );
}

export default function useChatDialogsController({
  threadMenuAnchor,
  messageMenuAnchor,
  composerMenuAnchor,
  emojiAnchorEl,
  shareOpen,
  forwardOpen,
  fileDialogOpen,
  attachmentPreview,
  documentPreview,
  messageReadsOpen,
  searchOpen,
  structuredDialog,
  isMobile,
  infoOpen,
  preloadOnIdle = false,
}) {
  const shouldRenderChatDialogs = useMemo(
    () => computeShouldRenderChatDialogs({
      threadMenuAnchor,
      messageMenuAnchor,
      composerMenuAnchor,
      emojiAnchorEl,
      shareOpen,
      forwardOpen,
      fileDialogOpen,
      attachmentPreview,
      documentPreview,
      messageReadsOpen,
      searchOpen,
      structuredDialog,
      isMobile,
      infoOpen,
    }),
    [
      attachmentPreview,
      composerMenuAnchor,
      documentPreview,
      emojiAnchorEl,
      fileDialogOpen,
      forwardOpen,
      infoOpen,
      isMobile,
      messageMenuAnchor,
      messageReadsOpen,
      searchOpen,
      shareOpen,
      structuredDialog,
      threadMenuAnchor,
    ],
  );

  useEffect(() => {
    if (!shouldRenderChatDialogs) return undefined;
    void loadChatDialogsModule();
    return undefined;
  }, [shouldRenderChatDialogs]);

  useEffect(() => {
    if (!preloadOnIdle || typeof window === 'undefined') return undefined;
    const prefetchDialogs = () => {
      void loadChatDialogsModule();
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(prefetchDialogs, { timeout: 1500 });
      return () => window.cancelIdleCallback?.(idleId);
    }
    const timeoutId = window.setTimeout(prefetchDialogs, 900);
    return () => window.clearTimeout(timeoutId);
  }, [preloadOnIdle]);

  return {
    loadChatDialogsModule,
    shouldRenderChatDialogs,
  };
}
