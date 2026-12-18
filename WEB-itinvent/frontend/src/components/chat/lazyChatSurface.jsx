import { useEffect, useState } from 'react';
import { Alert, Button, CircularProgress, Dialog, DialogContent } from '@mui/material';

// Cache only successful imports. A failed chunk must not take down the route or
// permanently poison the lazy component; allow retry without losing the thread.
export default function lazyChatSurface(load, { inline = false } = {}) {
  let loaded;
  return function DeferredChatSurface({ open = true, ...props }) {
    const [Surface, setSurface] = useState(() => loaded);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
      if (!open) {
        setFailed(false);
        return undefined;
      }
      if (Surface || failed) return undefined;
      let cancelled = false;
      load().then(({ default: Component }) => {
        loaded = Component;
        if (!cancelled) setSurface(() => Component);
      }, () => {
        if (!cancelled) setFailed(true);
      });
      return () => { cancelled = true; };
    }, [open, Surface, failed]);

    // Keep the loaded dialog mounted for its normal MUI close transition.
    if (Surface) return <Surface open={open} {...props} />;
    if (!open) return null;
    const status = failed ? (
      <Alert
        severity="error"
        action={(
          <>
            <Button color="inherit" onClick={() => setFailed(false)}>Повторить</Button>
            {props.onClose ? <Button color="inherit" onClick={props.onClose}>Закрыть</Button> : null}
          </>
        )}
      >
        Не удалось загрузить окно.
      </Alert>
    ) : <CircularProgress size={24} aria-label="Загрузка" />;
    if (inline) return status;
    return (
      <Dialog open onClose={props.onClose} aria-label="Загрузка окна">
        <DialogContent>{status}</DialogContent>
      </Dialog>
    );
  };
}
