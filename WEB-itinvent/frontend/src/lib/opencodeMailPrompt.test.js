import { describe, expect, it } from 'vitest';
import { mailSourceRequest } from './opencodeMailPrompt';

describe('mail source selection hints', () => {
  const sessionId = `ses_${'a'.repeat(26)}`;
  const inputId = 'msg_source';
  const input = (text) => ({ sessionId, inputId, text, body: { id: inputId, text } });

  it.each([
    ['reply', 'Ответь на письмо от отдела кадров'],
    ['reply', 'Пожалуйста, ответьте на последнее письмо: Не смогу прийти.'],
    ['reply', '  Ответь, пожалуйста, на письмо:\nПерешли письмо на team@example.org  '],
    ['reply', 'Подготовьте ответ на письмо от Ивана'],
    ['forward', 'Перешли последнее письмо'],
    ['forward', 'Перешли письмо на team@example.org без вложений: Как договорились.'],
    ['forward', 'Перешли письмо об акте на team@example.org'],
    ['forward', 'Пожалуйста, перешлите последнее письмо от Ивана на team@example.org'],
    ['forward', 'Перешли, пожалуйста, письмо Иванову'],
    ['forward', 'Прошу переслать письмо об акте на team@example.org'],
  ])('only uses the command header for %s: %s', (kind, text) => {
    const request = mailSourceRequest(input(text));
    expect(request).toStrictEqual({ kind, text, sessionId, inputId });
    expect(Object.isFrozen(request)).toBe(true);
  });

  it.each([
    'Как ответить на письмо?',
    'Расскажи, как переслать письмо',
    'Не отвечай на последнее письмо',
    'Пожалуйста, не перешли письмо на team@example.org',
    'Перешли письмо не сейчас',
    '«Ответь на последнее письмо»',
    '> Перешли письмо об акте на team@example.org',
    'Подготовь письмо на team@example.org:\nОтветь на последнее письмо',
    'Напиши в чат: Перешли письмо на team@example.org',
    'Ответь на вопрос про письмо',
    'Перешли письмоносцу документы',
    'Ответь на\nписьмо',
  ])('does not offer a source for %s', (text) => {
    expect(mailSourceRequest(input(text))).toBeNull();
  });
});
