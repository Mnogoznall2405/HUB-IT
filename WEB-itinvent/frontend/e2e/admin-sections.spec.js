/* global localStorage, document, URL, getComputedStyle */
import { expect, test } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд HUB');
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  const user = {
    id: 740, role: 'admin', username: 'test_motion', full_name: 'Тест HUB', is_active: true,
    permissions: ['settings.users.manage', 'settings.sessions.manage', 'chat.ai.use'],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' });
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('selected_database', 'ITINVENT');
    const progressKey = 'hubit.tours.v1.' + person.id;
    if (!localStorage.getItem(progressKey)) localStorage.setItem(progressKey, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
  }, user);
  await page.route(/^https?:\/\/[^/]+\/api\//, route => {
    const path = new URL(route.request().url()).pathname;
    let json = { items: [], total: 0 };
    if (path.endsWith('/auth/users')) json = [
      { id: 8, role: 'user', full_name: 'Анна Орлова', username: 'a.orlova', is_active: true,
        department: 'Отдел проектирования', auth_source: 'ldap', mailbox_email: 'a.orlova@example.org' },
      { id: 9, role: 'user', full_name: 'Алексей Волков', username: 'volkov', is_active: false,
        department: 'Служба поддержки', auth_source: 'local' },
    ];
    if (path.endsWith('/auth/sessions')) json = [
      {session_id:'one',username:'a.orlova',role:'user',status:'active',device_label:'Рабочая станция', ip_address:'192.0.2.1',is_current:true,created_at:'2026-12-29T04:30:00Z',last_seen_at:'2026-12-29T07:40:00Z',expires_at:'2027-01-03T04:30:00Z',user_agent:'Chrome · Windows'},
      {session_id:'two',username:'volkov',role:'user',status:'terminated',device_label:'Ноутбук', ip_address:'192.0.2.2'},
    ];
    if (path.endsWith('/departments')) json = {items:[{id:7,name:'Проектирование',members_count:1,managers_count:0,source:'AD'}]};
    if (path.endsWith('/departments/7/members')) json = {items:[
      {user_id:8,role:'member',is_active:true,user:{username:'a.orlova',full_name:'Анна Орлова',job_title:'Главный специалист по проектированию'}},
    ]};
    if (path.endsWith('/inventory/dlp/work-schedules')) json = {branches:['Тюмень','Москва'],items:[]};
    if (path.endsWith('/my-files/admin/user-stats')) json = {total:1,totals:{files_count:24,used_bytes:819200,stored_bytes:819200,processing_queue:1},
      items:[{user_id:8,username:'a.orlova',full_name:'Анна Орлова',files_count:24,used_bytes:819200,folders_count:2,quota_limit_bytes:10737418240}]};
    if (path.endsWith('/ad-users/import-candidates')) json = [
      {login:'a.orlova', display_name:'Анна Орлова',department:'Проектирование',title:'Главный специалист',
       mail:'a.orlova@example.org',import_status:'new'},
    ];
    if (path.endsWith('/chat/admin/groups/ownerless')) json = {items:[
      {id:'group-1',title:'Проектирование и сопровождение объектов регионального отделения'},
    ]};
    if (path.endsWith('/feedback')) json = {total:1,counts:{new:1},items:[
      {id:7,title:'Поиск по филиалу',message:'Добавьте фильтр по филиалу рядом со строкой поиска.',category:'idea',status:'new'},
    ]};
    if (path.endsWith('/auth/me')) json = user;
    if (path.endsWith('/database/current')) json = { id: 'ITINVENT', name: 'HUB' };
    return route.fulfill({ json });
  });
});


const sections = ["departments","ad-users","sessions","work-schedules","references","ai-bots","my-files","feedback","chat-groups","hub-desktop","system"];

async function checkWidth(page) {
  await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll('main, table, .MuiTableContainer-root, .MuiTablePagination-root, [data-admin-table]'))
    .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
    .map(node => node.tagName + ' ' + node.scrollWidth))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}

test('Система переключает разделы и сохраняет введённые данные до отправки', async ({page})=>{
  await page.goto('/admin/system');
  const ip=page.getByLabel('Разрешённые IP',{exact:true});
  await ip.fill('192.0.2.14');
  await page.getByRole('button',{name:'Переменные',exact:true}).click();
  await expect(ip).not.toBeVisible();
  await expect(page.getByLabel('Поиск переменной')).toBeVisible();
  await page.getByRole('button',{name:'Группы паролей',exact:true}).click();
  await expect(page.getByLabel('Новая группа')).toBeVisible();
  await page.getByRole('button',{name:'Вход',exact:true}).click();
  await expect(ip).toHaveValue('192.0.2.14');
});

test('Поиск сессии, фильтр активности и доступ к командам без выполнения', async ({page})=>{
  await page.goto('/admin/sessions');
  const search=page.getByRole('searchbox',{name:'Поиск сессии'});
  await expect(page.getByText('a.orlova',{exact:true})).toBeVisible();
  await search.fill('ноутбук');
  await expect(page.getByText('volkov',{exact:true})).toBeVisible();
  await expect(page.getByText('a.orlova',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Только активные'}).click();
  await expect(page.getByText('Сессии не найдены.')).toBeVisible();
  await search.clear();
  await expect(page.getByText('a.orlova',{exact:true})).toBeVisible();
  await expect(page.getByText('volkov',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Обслуживание'}).click();
  await expect(page.getByText(/Команды действуют для всех пользователей/)).toBeVisible();
  for (const name of ['Очистить устаревшие','Удалить неактивные','Нормализовать лимит']) {
    const confirm = page.waitForEvent('dialog').then(async dialog => {
      const message = dialog.message();
      await dialog.dismiss();
      return message;
    });
    await page.getByRole('button',{name}).click();
    expect(await confirm).toContain('Фильтры списка не учитываются');
  }
  await expect(page.getByText('a.orlova',{exact:true})).toBeVisible();
});

test('Телефон, редактирование графика и действия в строках', async ({page})=>{
  await page.setViewportSize({width:360,height:800});
  await page.goto('/admin/work-schedules');
  await page.getByRole('button',{name:'Задать'}).first().click();
  await expect(page.getByLabel('начало дня')).toBeVisible();
  await expect(page.getByRole('button',{name:'Сохранить',exact:true})).toBeVisible();
  await checkWidth(page);
  await page.goto('/admin/departments');
  await expect(page.getByText('Анна Орлова')).toBeVisible();
  await page.getByRole('checkbox').first().click();
  await expect(page.getByRole('checkbox').first()).toBeChecked();
  await checkWidth(page);
  await page.goto('/admin/sessions');
  await page.getByRole('button',{name:'Действия с сессией'}).first().click();
  await expect(page.getByText('Завершить',{exact:true})).toBeVisible();
});

test('Все разделы открываются и меняют компоновку без потери заголовка',async({page})=>{
  for(const key of sections){
    await page.setViewportSize({width:1280,height:800});
    await page.goto('/admin/'+key);
    const category=page.getByTestId('account-category-'+key);
    await expect(category).toHaveAttribute('aria-current','page');
    await expect(page.getByRole('heading',{level:1})).toHaveCount(1);
    await checkWidth(page);
    await page.setViewportSize({width:360,height:800});
    await expect(page.getByRole('button',{name:'Все категории'})).toBeVisible();
    await expect(page.getByRole('heading',{level:1})).toHaveCount(1);
    await checkWidth(page);
  }
});

test('Узкий экран, поиск в AD, выбор кандидата и редактирование лимита без отправки', async ({page})=>{
  await page.setViewportSize({width:320,height:760});
  await page.emulateMedia({reducedMotion:'reduce',colorScheme:'light'});
  await page.goto('/admin/ad-users');
  await page.getByLabel('Поиск по фамилии').fill('Орлова');
  await page.getByRole('checkbox',{name:'Выбрать a.orlova'}).check();
  await expect(page.getByRole('button',{name:'Импортировать выбранных (1)'})).toBeEnabled();
  await checkWidth(page);
  await page.goto('/admin/my-files');
  await page.getByRole('button',{name:'Изменить лимит'}).click();
  await expect(page.getByRole('button',{name:'Сохранить лимит'})).toBeVisible();
  await checkWidth(page);
  await page.getByRole('tab',{name:'Все файлы'}).click();
  await expect(page.getByTestId('my-files-admin-browser')).toBeVisible();
  await checkWidth(page);
});
