import useMediaQuery from '@mui/material/useMediaQuery';

// Keep the same component tree through rotation, including on iOS Home Screen.
export default function usePhoneLayout(widthQuery) {
  const standalone = typeof navigator !== 'undefined' && navigator.standalone === true
    ? ''
    : '(display-mode: standalone) and ';
  return useMediaQuery(
    `${widthQuery}, ${standalone}(pointer: coarse) and (orientation: landscape) and (max-height: 599.95px)`,
  );
}
