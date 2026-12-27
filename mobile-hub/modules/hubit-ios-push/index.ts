import { requireOptionalNativeModule } from 'expo-modules-core';

export default requireOptionalNativeModule<{
  getFcmTokenAsync(apns: string): Promise<string | null>;
}>('HubitIosPush');
