import {
  rememberSystemIntentDestination,
  routeSystemIntentPath,
} from '../src/navigation/systemIntent';

export async function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  // The share gate consumes the extension's App Group payload. Don't
  // replace a user's open screen just because the extension woke the app.
  if (path === 'hubit://expo-sharing') return null;
  const destination = routeSystemIntentPath(path);
  rememberSystemIntentDestination(destination);
  return destination;
}
