import { getTaskAssigneeEntries } from '../../pages/tasks/taskUserUtils';

export function taskPerspective(task, user) {
  const id = Number(user?.id);
  const mine = value => id > 0 && Number(value) === id;
  const creator = mine(task.created_by_user_id);
  const controller = mine(task.controller_user_id);
  const entries = getTaskAssigneeEntries(task);
  const ids = Array.isArray(task.assignee_user_ids) && task.assignee_user_ids.length
    ? task.assignee_user_ids : [task.assignee_user_id];
  const assigned = ids.some(mine) || entries.some(item => mine(item?.user_id ?? item?.id));
  const names = entries.map(person => String(person?.full_name || person?.username || '').trim()).filter(Boolean);
  const others = Math.max(entries.length, ids.length) - Math.min(2, names.length);
  const people = names.length ? names.slice(0, 2).join(', ') + (others > 0 ? ' +' + others : '')
    : String(task.assignee_full_name || task.assignee_username || '').trim();
  const review = String(task.status).toLowerCase() === 'review';
  const role = creator ? 'постановщик' : 'контролёр';
  const owner = people ? (entries.length > 1 ? 'Исполнители — ' : 'Исполнитель — ') + people : '';
  const overdue = task.is_overdue ? 'Срок прошёл. ' : '';

  if (review && (creator || (controller && !assigned))) {
    return {
      group: 'review', needsReview: true, label: 'На проверке', detail: owner || 'Ожидает вашей проверки',
      hint: [owner, 'Проверьте результат и дайте обратную связь.'].filter(Boolean).join('. '),
      context: ['Я ' + role, owner, 'мне проверить результат'].filter(Boolean).join(' · '),
      request: 'Помоги составить список проверок и дать обратную связь исполнителю.',
    };
  }
  if (review && assigned) {
    return {
      group: 'review', countedAsReviewer: controller, label: 'Ожидает проверки', detail: 'Работа сдана',
      hint: 'Вы передали результат на проверку. Дождитесь решения или уточните статус.',
      context: 'Я исполнитель, работа сдана, жду проверки',
      request: 'Составь короткий запрос о результате проверки моей работы.',
    };
  }
  if (assigned) {
    return {
      group: 'mine', label: 'Мне выполнить', detail: entries.length > 1 ? 'Совместная задача' : '',
      hint: overdue + (task.is_overdue ? 'Оцените оставшуюся работу и сообщите постановщику новый срок.'
        : task.has_unread_comments ? 'Прочитайте новый комментарий перед продолжением работы.' : 'Проверьте срок и выберите первый шаг.'),
      context: creator ? 'Я постановщик и исполнитель, мне выполнить' : 'Я исполнитель, мне выполнить',
      request: 'Помоги сформулировать мой следующий шаг и ответ постановщику.',
    };
  }
  if (creator || controller) {
    return {
      group: 'control', label: 'На контроле', detail: owner || 'Вы ' + role,
      hint: [owner, overdue + 'Уточните статус' + (task.is_overdue ? ' и запросите новый срок.' : '.')].filter(Boolean).join('. '),
      context: ['Я ' + role, owner, 'контролирую выполнение, сам не исполняю'].filter(Boolean).join(' · '),
      request: 'Подготовь вежливое напоминание исполнителю. Запроси статус и ожидаемый срок. Не отправляй сообщение.',
    };
  }
  return {
    group: 'other', label: review ? 'На проверке' : 'Задача', detail: owner,
    hint: [owner, overdue + 'Откройте карточку, чтобы уточнить ответственного и статус.'].filter(Boolean).join('. '),
    context: 'Моя роль не указана' + (owner ? ' · ' + owner : ''),
    request: 'Помоги уточнить статус и ответственного за задачу.',
  };
}
