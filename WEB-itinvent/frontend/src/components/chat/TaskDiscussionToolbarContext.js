import { createContext } from 'react';

// The task owns navigation; the embedded thread supplies its own controls.
export const TaskDiscussionToolbarContext = createContext(undefined);

// The side panel keeps the thread header with a separate expand control.
export const TaskDiscussionInlineContext = createContext(null);

// The task queue and tabs must not unmount a thread with an active upload.
export const TaskDiscussionUploadContext = createContext(null);
