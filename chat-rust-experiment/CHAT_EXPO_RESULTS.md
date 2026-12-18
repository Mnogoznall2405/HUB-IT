# Мобильный чат Expo — локальная проверка

**Пройдено 929/929 тестов чата в 120 наборах.** Полный прогон `mobile-hub`: 3128/3128 тестов, 397/397 наборов, 0 ошибок, пропусков и TODO. Jest: 349,952 с. TypeScript `tsc --noEmit`: код 0, диагностик нет (38 с).

| Непересекающиеся группы по пути файла | Наборы | Пройдено тестов |
|---|---:|---:|
| `src/chat` | 55 | 424 |
| `src/components/chat` | 40 | 203 |
| `src/screens/chat` | 18 | 248 |
| Другие пути с `chat` без учёта регистра, включая API и офлайн-историю | 7 | 54 |
| Остальные в `src/{offline,notifications,lifecycle,realtime,network,share,navigation,files}` | 51 | 325 |
| Прочие мобильные проверки | 226 | 1874 |

В числе проверок: доставка и ACK, обрыв сокета и восстановление подписок, дубли и порядок, очереди, офлайн-история, фоновые отправки, разбор API, Markdown и структурированных сообщений. В `src/chat/nativeChatOutbox.test.ts:196,588` проверены успешный повтор после тайм-аута с тем же ID и успех на девятой попытке после восьми ответов 503; в `src/chat/nativeChatBackgroundDrain.test.ts:106` — опустошение очереди после шести 503.

**Условия.** Windows, Node 26.13.0, Expo 57.0.19, Jest 29.7.0, jest-expo 57.0.5, TypeScript 6.0.3. Из `mobile-hub` последовательно запущены локальные команды (`$d` — новая временная папка в `.codex_tmp`, также `TEMP` и `TMP`):

```powershell
$d=(New-Item -ItemType Directory -Path ('../.codex_tmp/expo-chat-'+[guid]::NewGuid().ToString('N'))).FullName
$env:TEMP=$d; $env:TMP=$d; $env:NODE_ENV='test'; $env:NODE_OPTIONS=''; $env:NODE_DISABLE_COMPILE_CACHE='1'
$env:EXPO_NO_DOTENV='1'; $env:EXPO_OFFLINE='1'; $env:EXPO_NO_TELEMETRY='1'
node --permission --allow-fs-read=* "--allow-fs-write=$d" node_modules/jest/bin/jest.js --ci --runInBand --coverage=false --watchman=false --json --colors=false
node --permission --allow-fs-read=* node_modules/typescript/bin/tsc --noEmit --pretty false
```

**Ограничения.** Один процесс Jest, без установки, загрузки `.env`, доступа к сети, записи в исходники и обращения к production. Сокет, API и нативные интерфейсы моделируются тестами. Реальная доставка через сервер, Android/Hermes, FCM и работа в фоне на устройстве не проверялись.
