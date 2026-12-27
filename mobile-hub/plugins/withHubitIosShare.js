const { withDangerousMod } = require('expo/config-plugins');
const fs = require('node:fs');
const path = require('node:path');

// The SDK 57 extension writes to the app group by basename. Two providers
// can both send "image.jpg", or a new share can overwrite an open draft.
module.exports = config => withDangerousMod(config, ['ios', async mod => {
  const file = path.join(mod.modRequest.platformProjectRoot, 'expo-sharing-extension', 'ShareIntoViewController.swift');
  const source = fs.readFileSync(file, 'utf8');
  const target = 'let destinationURL = containerURL.appendingPathComponent(fileName)';
  if (source.split(target).length !== 3) throw new Error('Review expo-sharing file destinations after updating Expo');
  // Some document providers advertise only their concrete UTI (e.g. DOCX),
  // not public.file-url. Prefer the SDK's specific text and media handlers.
  const textHandler = 'return await handleText(provider)\n    }';
  if (!source.includes(textHandler)) throw new Error('Review expo-sharing provider handlers after updating Expo');
  const handlers = source.replace(textHandler, textHandler + [
    '',
    '    if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier) {',
    '      return await handleFile(provider, type: .file, utType: .data)',
    '    }',
  ].join('\n'));
  fs.writeFileSync(file, handlers.replaceAll(target, [
    'let folder = containerURL.appendingPathComponent("HubitShare-" + UUID().uuidString, isDirectory: true)',
    '    do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false) }',
    '    catch { return nil }',
    '    let destinationURL = folder.appendingPathComponent(fileName)',
  ].join('\n')));
  return mod;
}]);
