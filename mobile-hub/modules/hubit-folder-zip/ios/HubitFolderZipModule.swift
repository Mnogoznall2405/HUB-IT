import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

private final class FolderSelection: NSObject, UIDocumentPickerDelegate {
  let finish: (URL?) -> Void

  init(_ finish: @escaping (URL?) -> Void) {
    self.finish = finish
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(nil)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(urls.first)
  }
}

private func packFolder(_ folder: URL) throws -> [String: Any] {
  guard folder.startAccessingSecurityScopedResource() else {
    throw CocoaError(.fileReadNoPermission)
  }
  defer { folder.stopAccessingSecurityScopedResource() }

  let manager = FileManager.default
  let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey, .fileSizeKey]
  var readError: Error?
  guard try folder.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true,
        let entries = manager.enumerator(at: folder, includingPropertiesForKeys: Array(keys),
          errorHandler: { _, error in readError = error; return false }) else {
    throw CocoaError(.fileReadUnknown)
  }
  let limit = 1024 * 1024 * 1024
  var count = 0
  var bytes = 0
  for case let url as URL in entries {
    let values = try url.resourceValues(forKeys: keys)
    guard values.isSymbolicLink != true, entries.level <= 33 else {
      throw CocoaError(.fileReadUnsupportedScheme)
    }
    if values.isDirectory == true { continue }
    guard values.isRegularFile == true, let size = values.fileSize else {
      throw CocoaError(.fileReadUnknown)
    }
    guard count < 20_000, size <= limit - bytes else { throw CocoaError(.fileReadTooLarge) }
    count += 1
    bytes += size
  }
  if let readError { throw readError }
  guard count > 0 else { throw CocoaError(.fileNoSuchFile) }

  // With .forUploading iOS supplies a temporary ZIP for a directory, including
  // iCloud files. Its URL is valid only inside the coordination block.
  let cache = try manager.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
  let destination = cache.appendingPathComponent(UUID().uuidString + ".zip")
  var coordinationError: NSError?
  var copyError: Error?
  var size = 0
  NSFileCoordinator().coordinate(readingItemAt: folder, options: .forUploading, error: &coordinationError) { archive in
    do {
      let attributes = try archive.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
      guard attributes.isRegularFile == true, let length = attributes.fileSize, length > 0,
            length <= limit else { throw CocoaError(.fileReadTooLarge) }
      try manager.copyItem(at: archive, to: destination)
      size = length
    } catch { copyError = error }
  }
  if let error = copyError ?? coordinationError {
    try? manager.removeItem(at: destination)
    throw error
  }
  let name = folder.lastPathComponent
  return ["canceled": false, "asset": [
    "uri": destination.absoluteString, "name": name + ".zip", "mimeType": "application/zip",
    "size": size, "fileCount": count, "totalBytes": bytes, "folderName": name
  ] as [String: Any]]
}

public final class HubitFolderZipModule: Module {
  private var selection: FolderSelection?

  public func definition() -> ModuleDefinition {
    Name("HubitFolderZip")
    AsyncFunction("pickAndZipFolderAsync") { (promise: Promise) in
      guard self.selection == nil,
            let host = self.appContext?.utilities?.currentViewController(),
            host.view.window != nil, !host.isBeingDismissed else {
        promise.reject("E_FOLDER_PICKER", "Не удалось открыть выбор папки.")
        return
      }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
      self.selection = FolderSelection { [weak self] url in
        self?.selection = nil
        guard let url else {
          promise.resolve(["canceled": true])
          return
        }
        DispatchQueue.global(qos: .userInitiated).async {
          do { promise.resolve(try packFolder(url)) }
          catch {
            promise.reject("E_FOLDER_ZIP", "Не удалось упаковать папку. Проверьте доступ, наличие файлов и лимиты в 1 ГБ и 20 000 файлов.")
          }
        }
      }
      picker.delegate = self.selection
      host.present(picker, animated: true)
    }.runOnQueue(.main)
  }
}
