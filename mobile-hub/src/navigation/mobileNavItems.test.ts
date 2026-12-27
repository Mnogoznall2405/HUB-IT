import {
  getMailNavigationBadgeMeta,
  getNavigationBadgeCount,
  getVisibleNavigationItems,
  isNavigationItemActive,
  navigationItems,
  resolveActiveBottomNavPath,
  resolveMobileNavigationItems,
} from './mobileNavItems';
import { resolveShellTabPath } from './nativeAccountRoutes';
import { hrefForPortalPath } from './moduleRegistry';

const admin = { role: 'admin' };
const allow = () => true;

describe('resolveMobileNavigationItems', () => {
  it('highlights each destination when pinned and Menu when unpinned', () => {
    const auth = { user: admin, hasPermission: allow };
    const all = getVisibleNavigationItems(auth);
    for (const item of all) {
      const current = resolveShellTabPath(item.path);
      const pinned = resolveMobileNavigationItems({ ...auth, selectedPaths: [item.path, '/dashboard'] });
      const unpinned = resolveMobileNavigationItems({ ...auth, selectedPaths: [item.path === '/dashboard' ? '/chat' : '/dashboard'] });
      expect(resolveActiveBottomNavPath(current, pinned, all)).toBe(item.path);
      expect(resolveActiveBottomNavPath(current, unpinned, all)).toBe('/menu');
    }
  });

  it('keeps dashboard and feed visibility independent for custom roles', () => {
    const visible = (grant: string) => getVisibleNavigationItems({
      user: { role: 'user' }, hasPermission: key => key === grant,
    }).map(item => item.path);
    expect(visible('dashboard.read')).not.toContain('/feed');
    expect(visible('announcements.read')).toContain('/feed');
    expect(visible('announcements.read')).not.toContain('/dashboard');
  });

  it('routes the OpenCode portal path to the embedded shell screen', () => {
    expect(hrefForPortalPath('/ai-agent')).toEqual({ pathname: '/(shell)/ai-agent' });
  });

  it('exposes only native-enabled modules and hides web-only pages', () => {
    const paths = navigationItems.map((item) => item.path);
    expect(paths).toEqual(expect.arrayContaining([
      '/dashboard', '/feed', '/tasks', '/chat', '/mail', '/docflow',
      '/address-book', '/company-structure', '/my-files', '/database',
      '/passwords', '/mfu', '/statistics', '/monitoring', '/computers',
    ]));
    [
      '/tickets', '/networks', '/vcs', '/dlp', '/kb', '/file-egress',
      '/scan-center', '/groups-access', '/warehouse-1c',
    ].forEach((path) => expect(paths).not.toContain(path));
  });

  it('requires computers.read to show Computers in the menu and saved tabs', () => {
    for (const allowed of [true, false]) {
      const hasPermission = (permission: string) => permission !== 'computers.read' || allowed;
      const menu = getVisibleNavigationItems({ hasPermission });
      const tabs = resolveMobileNavigationItems({ hasPermission, selectedPaths: ['/computers'] });
      for (const items of [menu, tabs]) {
        expect(items.some(item => item.path === '/computers')).toBe(allowed);
      }
    }
  });

  it('keeps all four pinned items when the shared assistant is available', () => {
    const items = resolveMobileNavigationItems({
      selectedPaths: ['/dashboard', '/tasks', '/chat', '/mail'],
      user: admin,
      hasPermission: allow,
    });
    expect(items.map((item) => item.path)).toEqual([
      '/dashboard',
      '/tasks',
      '/chat',
      '/mail',
      '/ai-agent',
      '/menu',
    ]);
  });

  it('honours the saved selection order instead of catalog order', () => {
    const items = resolveMobileNavigationItems({
      selectedPaths: ['/mail', '/dashboard', '/tasks'],
      user: admin,
      hasPermission: allow,
    });
    expect(items.map((item) => item.path)).toEqual(['/mail', '/dashboard', '/tasks', '/ai-agent', '/menu']);
  });

  it('keeps a short saved selection instead of refilling it with defaults', () => {
    const items = resolveMobileNavigationItems({
      selectedPaths: ['/tasks', '/chat'],
      user: admin,
      hasPermission: allow,
    });
    expect(items.map((item) => item.path)).toEqual(['/tasks', '/chat', '/ai-agent', '/menu']);
  });

  it('hides items without permission and still shows Menu', () => {
    const items = resolveMobileNavigationItems({
      selectedPaths: ['/dashboard', '/tasks', '/chat', '/mail'],
      user: { role: 'user' },
      hasPermission: (permission) => permission === 'dashboard.read',
    });
    expect(items.map((item) => item.path)).toContain('/menu');
    expect(items.some((item) => item.path === '/tasks')).toBe(false);
    expect(items.some((item) => item.path === '/ai-agent')).toBe(false);
    expect(items.some((item) => item.path === '/dashboard')).toBe(true);
  });
});

describe('navigation badges', () => {
  it('reads task, chat and mail counters', () => {
    expect(getNavigationBadgeCount('/tasks', { tasks_open: 4 })).toBe(4);
    expect(getNavigationBadgeCount('/chat', { chat_messages_unread_total: 2 })).toBe(2);
    expect(getNavigationBadgeCount('/mail', { mail_unread: 9 })).toBe(9);
    expect(getNavigationBadgeCount('/dashboard', { tasks_open: 4 })).toBe(0);
  });

  it('passes the server chat unread total (chats + AI) to the badge unchanged', () => {
    // AUDIT-AI-NOTIF: chat_messages_unread_total уже включает ИИ-диалоги
    // (chat_conversation_read_store не фильтрует kind) — на клиенте не досчитываем.
    expect(getNavigationBadgeCount('/chat', { chat_messages_unread_total: 7 })).toBe(7);
  });

  it('shows a warning badge when mail state is unknown', () => {
    const meta = getMailNavigationBadgeMeta('unknown', 0);
    expect(meta.showBadge).toBe(true);
    expect(meta.badgeContent).toBe('?');
    expect(meta.needsAttention).toBe(true);
  });
});

describe('active tab', () => {
  it('marks chat threads as the chat tab and overflow routes as menu', () => {
    expect(isNavigationItemActive('/chat', '/chat/abc')).toBe(true);
    const items = resolveMobileNavigationItems({
      selectedPaths: ['/dashboard', '/tasks', '/chat', '/mail'],
      user: admin,
      hasPermission: allow,
    });
    expect(resolveActiveBottomNavPath('/settings', items, items)).toBe('/menu');
    expect(resolveActiveBottomNavPath('/menu/profile', items, items)).toBe('/menu');
    expect(resolveActiveBottomNavPath('/admin/users', items, items)).toBe('/menu');
    expect(resolveActiveBottomNavPath('/tasks', items, items)).toBe('/tasks');
  });

  it('highlights address book in the bar and falls back to Menu when it is overflow', () => {
    const withAddressBook = resolveMobileNavigationItems({
      selectedPaths: ['/dashboard', '/tasks', '/address-book', '/mail'],
      user: admin,
      hasPermission: allow,
    });
    const withoutAddressBook = resolveMobileNavigationItems({
      selectedPaths: ['/dashboard', '/tasks', '/chat', '/mail'],
      user: admin,
      hasPermission: allow,
    });
    const allItems = getVisibleNavigationItems({ user: admin, hasPermission: allow });
    expect(resolveActiveBottomNavPath('/address-book', withAddressBook, allItems)).toBe('/address-book');
    expect(resolveActiveBottomNavPath('/address-book', withoutAddressBook, allItems)).toBe('/menu');
  });
});
