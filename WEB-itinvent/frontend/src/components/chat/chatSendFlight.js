const FLIGHT_DURATION_MS = 280;
const FLIGHT_EASING = 'cubic-bezier(0.25, 0.1, 0.25, 1)';
const FLIGHT_STYLE_ID = 'chat-send-flight-style';

function injectFlightStyles() {
  if (document.getElementById(FLIGHT_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = FLIGHT_STYLE_ID;
  style.textContent = `
.chat-send-flight-overlay{box-sizing:border-box;pointer-events:none;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.chat-send-flight-overlay p{margin:0!important}
.chat-send-flight-overlay .chat-composer-emoji-token{display:inline-block;width:1.22em;height:1.22em;margin:0 .04em;vertical-align:-.26em;object-fit:contain}
`;
  document.head.appendChild(style);
}

function escapeSelector(value) {
  if (window.CSS?.escape) return window.CSS.escape(String(value));
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

function measureComposerInk(composer, fallbackRect) {
  const walker = document.createTreeWalker(
    composer,
    window.NodeFilter.SHOW_TEXT | window.NodeFilter.SHOW_ELEMENT,
  );
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const includeRect = (rect) => {
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  };
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.nodeValue) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      Array.from(range.getClientRects()).forEach(includeRect);
      range.detach?.();
    } else if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'IMG') {
      includeRect(node.getBoundingClientRect());
    }
  }
  if (!Number.isFinite(left) || !Number.isFinite(right) || right <= left || bottom <= top) return fallbackRect;
  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

export function captureChatSendFlightSource() {
  if (typeof document === 'undefined') return null;
  const composer = document.querySelector('[data-testid="chat-composer-textarea"]');
  if (!composer) return null;
  const composerRect = composer.getBoundingClientRect();
  const rect = measureComposerInk(composer, composerRect);
  if (rect.width <= 0 || rect.height <= 0) return null;
  const computed = window.getComputedStyle(composer);
  return {
    html: composer.innerHTML,
    rect: {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    },
    color: computed.color,
    fontFamily: computed.fontFamily,
    fontSize: computed.fontSize,
    lineHeight: computed.lineHeight,
  };
}

function findFlightSurface(messageId) {
  const id = escapeSelector(messageId);
  return document.querySelector(`[data-message-render-key="${id}"] [data-chat-bubble-surface="true"]`)
    || document.querySelector(`[data-message-id="${id}"] [data-chat-bubble-surface="true"]`);
}

function runFlight(messageId, source) {
  if (!source || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  const surface = findFlightSurface(messageId);
  if (!surface) return;
  const target = surface.getBoundingClientRect();
  if (target.width <= 0 || target.height <= 0) return;

  injectFlightStyles();
  const targetComputed = window.getComputedStyle(surface);
  const overlay = document.createElement('div');
  overlay.className = 'chat-send-flight-overlay';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.innerHTML = source.html;
  Object.assign(overlay.style, {
    position: 'fixed',
    zIndex: 2500,
    left: `${source.rect.left}px`,
    top: `${source.rect.top}px`,
    width: `${source.rect.width}px`,
    height: `${source.rect.height}px`,
    color: source.color,
    fontFamily: source.fontFamily,
    fontSize: source.fontSize,
    lineHeight: source.lineHeight,
    borderRadius: targetComputed.borderRadius,
    backgroundColor: 'transparent',
  });
  document.body.appendChild(overlay);

  const overlayImages = Array.from(overlay.querySelectorAll('img[data-chat-emoji]'));
  const targetImages = Array.from(surface.querySelectorAll('img[data-chat-emoji]'));
  overlayImages.forEach((image, index) => {
    const targetImage = targetImages[index];
    if (!targetImage) return;
    const from = image.getBoundingClientRect();
    const to = targetImage.getBoundingClientRect();
    if (from.width <= 0 || from.height <= 0 || to.width <= 0 || to.height <= 0) return;
    if (Math.abs(to.width - from.width) < 1 && Math.abs(to.height - from.height) < 1) return;
    image.animate([
      { width: `${from.width}px`, height: `${from.height}px` },
      { width: `${to.width}px`, height: `${to.height}px` },
    ], {
      duration: FLIGHT_DURATION_MS,
      easing: FLIGHT_EASING,
      fill: 'forwards',
    });
  });

  const targetPadding = {
    paddingTop: targetComputed.paddingTop,
    paddingRight: targetComputed.paddingRight,
    paddingBottom: targetComputed.paddingBottom,
    paddingLeft: targetComputed.paddingLeft,
  };
  const animation = overlay.animate([
    {
      left: `${source.rect.left}px`,
      top: `${source.rect.top}px`,
      width: `${source.rect.width}px`,
      height: `${source.rect.height}px`,
      fontSize: source.fontSize,
      opacity: 1,
      backgroundColor: 'rgba(0, 0, 0, 0)',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      paddingLeft: '0px',
    },
    {
      left: `${target.left}px`,
      top: `${target.top}px`,
      width: `${target.width}px`,
      height: `${target.height}px`,
      fontSize: targetComputed.fontSize,
      opacity: 1,
      backgroundColor: targetComputed.backgroundColor,
      ...targetPadding,
      offset: 0.82,
    },
    {
      left: `${target.left}px`,
      top: `${target.top}px`,
      width: `${target.width}px`,
      height: `${target.height}px`,
      fontSize: targetComputed.fontSize,
      opacity: 0,
      backgroundColor: targetComputed.backgroundColor,
      ...targetPadding,
    },
  ], {
    duration: FLIGHT_DURATION_MS,
    easing: FLIGHT_EASING,
    fill: 'forwards',
  });

  const cancelWhenTargetLeaves = () => {
    if (!surface.isConnected) {
      animation.cancel();
      return;
    }
    if (!overlay.isConnected) return;
    window.requestAnimationFrame(cancelWhenTargetLeaves);
  };
  window.requestAnimationFrame(cancelWhenTargetLeaves);

  animation.finished.catch(() => {}).finally(() => {
    overlay.remove();
  });
}

export function scheduleChatSendFlight(messageId, source) {
  if (!messageId || !source || typeof window === 'undefined') return;
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => runFlight(messageId, source));
    });
  });
}
