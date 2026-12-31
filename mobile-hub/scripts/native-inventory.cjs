// Run from the mobile package. Do not persist the raw config (paths and build env).
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const app = require('../package.json');
const expoCli = require.resolve('expo/bin/cli');
const linking = path.join(path.dirname(require.resolve('expo-modules-autolinking/package.json')), 'bin/expo-modules-autolinking.js');

function readCli(cli, ...args) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1' },
  }));
}

const rows = new Map();
function record(name, version, os, details) {
  const row = rows.get(name) || { version };
  assert.equal(row.version, version, 'Разные версии ' + name);
  row[os] = [...new Set([...(row[os] || []), ...details])].sort();
  rows.set(name, row);
}

for (const os of ['ios', 'android']) {
  const apple = os === 'ios';
  const { modules } = readCli(linking, 'resolve', '--platform', apple ? 'apple' : os);
  for (const mod of modules) {
    const classes = apple
      ? mod.modules.map(m => m.class).concat(mod.appDelegateSubscribers, mod.reactDelegateHandlers)
      : mod.projects.flatMap(p => p.modules.map(m => m.classifier));
    const details = classes.filter(Boolean).map(name => name.split('.').pop());
    record(mod.packageName, mod.packageVersion, os, [
      mod.debugOnly ? 'Expo (debug)' : 'Expo', ...details,
    ]);
  }
  const { dependencies } = readCli(linking, 'react-native-config', '--platform', os);
  for (const [name, dep] of Object.entries(dependencies)) {
    if (dep.platforms[os]) record(name, require(path.join(dep.root, 'package.json')).version, os, ['RN']);
  }
}

// Compare platform declarations with actual discovery, including local modules
// that could otherwise silently disappear from both generated projects.
for (const name of fs.readdirSync(path.join(root, 'modules'))) {
  const config = path.join(root, 'modules', name, 'expo-module.config.json');
  if (!fs.existsSync(config)) continue;
  const mod = require(config);
  for (const platform of ['apple', 'android']) {
    const found = rows.get(name)?.[platform === 'apple' ? 'ios' : platform];
    assert.equal(Boolean(found), mod.platforms.includes(platform), name + ' / ' + platform);
    for (const klass of mod[platform]?.modules || []) {
      assert.ok(found?.includes(klass.split('.').pop()), 'Не подключён ' + klass);
    }
  }
}

const config = readCli(expoCli, 'config', '--type', 'introspect');
const { ios, android } = config._internal.modResults;
assert.equal(config.ios.bundleIdentifier, config.android.package);
assert.equal(config.ios.buildNumber, String(config.android.versionCode));
assert.ok(ios.entitlements['aps-environment'], 'Нет entitlement для push');
assert.ok(ios.entitlements['com.apple.security.application-groups']?.includes('group.' + config.ios.bundleIdentifier));
for (const mode of ['processing', 'remote-notification']) assert.ok(ios.infoPlist.UIBackgroundModes.includes(mode), mode);
for (const purpose of ['Camera', 'Microphone', 'PhotoLibrary', 'PhotoLibraryAdd', 'LocationWhenInUse', 'FaceID', 'Contacts', 'Motion']) {
  assert.match(ios.infoPlist['NS' + purpose + 'UsageDescription'] || '', /[а-я]/i, purpose);
}
for (const key of ['NSLocationAlwaysUsageDescription', 'NSLocationAlwaysAndWhenInUseUsageDescription']) {
  assert.ok(!ios.infoPlist[key], key);
}
const permissions = android.manifest.manifest['uses-permission'].map(item => item.$);
for (const name of ['WRITE_CONTACTS', 'READ_MEDIA_AUDIO', 'SYSTEM_ALERT_WINDOW']) {
  const entries = permissions.filter(item => item['android:name'] === 'android.permission.' + name);
  assert.ok(entries.length && entries.every(item => item['tools:node'] === 'remove'), name);
}
const lines = [
  '# Подключение нативных пакетов HUB-IT',
  '',
  'Сгенерировано командой `npm run native:check -- --write`. [Назначение и настройка](NATIVE_MODULES.md).',
  '',
  'Expo обозначает подключение через Expo Modules, RN через React Native CLI. Классы перечислены без пространства имён. «—» означает отсутствие регистрации на данной платформе. Пакеты разработки могут отсутствовать в релизном бинарном файле.',
  '',
  '| Пакет | Версия | Зависимость | iOS | Android |',
  '| --- | --- | --- | --- | --- |',
];
for (const name of [...rows.keys()].sort()) {
  const row = rows.get(name);
  const dependency = name.startsWith('hubit-') ? 'свой' : app.dependencies[name] ? 'прямая' : 'вложенная';
  lines.push('| ' + [name, row.version, dependency, row.ios?.join(', ') || '—', row.android?.join(', ') || '—'].join(' | ') + ' |');
}
const output = path.join(root, 'NATIVE_AUTOLINKING.md');
const content = lines.join('\n') + '\n';
if (process.argv.includes('--write')) fs.writeFileSync(output, content);
if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8').replace(/\r\n/g, '\n') !== content) {
  throw new Error('Состав модулей изменился. Сверьте изменения и запустите npm run native:check -- --write');
}
console.log('Пакетов:', rows.size, ...['ios', 'android'].map(os => os + ' ' + [...rows.values()].filter(r => r[os]).length));
