import type { File } from 'expo-file-system';
import { startActivityAsync } from 'expo-intent-launcher';
import { shareAsync } from 'expo-sharing';
import { Platform } from 'react-native';
import preview from '../../modules/hubit-file-preview';
import { isDownloadedAttachmentSizeValid, openNativeFile } from './nativeAttachmentDownloads';

jest.mock('expo-intent-launcher', () => ({ startActivityAsync: jest.fn() }));
jest.mock('expo-sharing', () => ({ isAvailableAsync: async () => true, shareAsync: jest.fn() }));
jest.mock('../../modules/hubit-file-preview', () => ({ __esModule: true, default: { previewAsync: jest.fn() } }));

describe('opening a downloaded document', () => {
  const file = {
    uri: 'file:///cache/report.pdf', name: 'report.pdf', type: 'application/pdf', contentUri: 'content://hub/report.pdf',
  } as File;
  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

  it('uses the detected PDF type and a read-only content URI when the Android server MIME is generic', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    await openNativeFile(file, 'application/octet-stream');
    expect(startActivityAsync).toHaveBeenCalledWith('android.intent.action.VIEW', {
      type: 'application/pdf', data: file.contentUri, flags: 1,
    });
    expect(shareAsync).not.toHaveBeenCalled();
  });

  it('offers the system chooser if Android lacks a viewer but preserves permission errors', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.mocked(startActivityAsync).mockRejectedValueOnce(new Error('No Activity found to handle Intent'));
    await openNativeFile(file);
    expect(shareAsync).toHaveBeenCalledWith(file.uri, expect.objectContaining({ mimeType: 'application/pdf' }));
    jest.mocked(startActivityAsync).mockRejectedValueOnce(new Error('Permission denied'));
    await expect(openNativeFile(file)).rejects.toThrow('Permission denied');
    expect(shareAsync).toHaveBeenCalledTimes(1);
  });

  it('prefers Quick Look on iOS and offers system handoff only for unsupported formats', async () => {
    jest.replaceProperty(Platform, 'OS', 'ios');
    jest.mocked(preview!.previewAsync).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await openNativeFile(file);
    expect(shareAsync).not.toHaveBeenCalled();
    await openNativeFile(file);
    expect(shareAsync).toHaveBeenCalledWith(file.uri, expect.objectContaining({ mimeType: 'application/pdf' }));
    expect(startActivityAsync).not.toHaveBeenCalled();
  });
});

describe('native chat attachment download validation', () => {
  it('trusts the authenticated response length instead of stale message metadata', () => {
    expect(isDownloadedAttachmentSizeValid(2048, 2048)).toBe(true);
    expect(isDownloadedAttachmentSizeValid(2048, null)).toBe(true);
    expect(isDownloadedAttachmentSizeValid(2048, 1024)).toBe(false);
  });
});
