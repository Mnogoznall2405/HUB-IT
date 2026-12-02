import {
  nativeMyFilesDestinationFromPortalPath,
  resolveNativeMyFilesEnabled,
} from './nativeMyFilesFeature';

it('maps only the exact private My Files screen', () => {
  expect(nativeMyFilesDestinationFromPortalPath('/my-files')).toEqual({ pathname: '/(shell)/my-files' });
  expect(nativeMyFilesDestinationFromPortalPath('/my-files/')).toEqual({ pathname: '/(shell)/my-files' });
  // Query params no longer reject the destination: unknown ones drop,
  // expiring=1 is forwarded so the screen can activate its filter.
  expect(nativeMyFilesDestinationFromPortalPath('/my-files?preview=f-1')).toEqual({ pathname: '/(shell)/my-files' });
  expect(nativeMyFilesDestinationFromPortalPath('/my-files?expiring=1')).toEqual({ pathname: '/(shell)/my-files', params: { expiring: '1' } });
  expect(nativeMyFilesDestinationFromPortalPath('/my-files?expiring=1#frag')).toBeNull();
  expect(nativeMyFilesDestinationFromPortalPath('/my-files/f-1')).toBeNull();
  expect(nativeMyFilesDestinationFromPortalPath('/shared-files/public-token')).toBeNull();
});

it('is default-on with an explicit rollback flag', () => {
  expect(resolveNativeMyFilesEnabled(undefined)).toBe(true);
  expect(resolveNativeMyFilesEnabled('true')).toBe(true);
  expect(resolveNativeMyFilesEnabled('false')).toBe(false);
});
