import { requireOptionalNativeModule } from 'expo-modules-core';

type FilePreview = {
  previewAsync(uri: string): Promise<boolean>;
};

export default requireOptionalNativeModule<FilePreview>('HubitFilePreview');
