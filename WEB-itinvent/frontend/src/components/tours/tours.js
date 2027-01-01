import DashboardRoundedIcon from '@mui/icons-material/DashboardRounded';
import ForumRoundedIcon from '@mui/icons-material/ForumRounded';
import TaskAltRoundedIcon from '@mui/icons-material/TaskAltRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';

export const tours = [
  {
    id: 'dashboard', title: 'Главная', path: '/dashboard', image: 'dashboard', icon: DashboardRoundedIcon,
    summary: 'Мой день, ассистент и входящие',
  },
  {
    id: 'chat', title: 'Чаты', path: '/chat', image: 'chat-group', icon: ForumRoundedIcon,
    summary: 'Поиск, папки и ответы с цитатой',
  },
  {
    id: 'tasks', title: 'Задачи', path: '/tasks', image: 'task-discussion', icon: TaskAltRoundedIcon,
    summary: 'Роли, фильтры и сроки поручений',
  },
  {
    id: 'settings', title: 'Настройки', path: '/settings', image: 'settings', icon: TuneRoundedIcon,
    summary: 'Оформление, уведомления и вход',
  },
];

export function findTarget(selector, inPage = false) {
  const root = inPage ? globalThis.document.querySelector('main') : globalThis.document;
  if (!root) return null;
  return Array.from(root.querySelectorAll(selector)).find(node => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || globalThis.getComputedStyle(node).visibility !== 'visible') return false;
    // Keep virtualized chat lists at the user's current scroll position.
    const scroll = node.closest('[data-testid="chat-sidebar-list-scroll"], [data-testid="chat-thread-scroll"]');
    if (scroll) {
      const bounds = scroll.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    }
    return true;
  });
}
