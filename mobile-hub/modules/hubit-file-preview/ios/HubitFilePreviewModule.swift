import ExpoModulesCore
import QuickLook

private final class AttachmentSource: NSObject, QLPreviewControllerDataSource {
  let url: NSURL

  init(url: URL) {
    self.url = url as NSURL
    super.init()
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    url
  }
}

public final class HubitFilePreviewModule: Module {
  // Quick Look holds its data source weakly.
  private var source: AttachmentSource?
  private weak var preview: QLPreviewController?

  public func definition() -> ModuleDefinition {
    Name("HubitFilePreview")

    AsyncFunction("previewAsync") { (url: URL) -> Bool in
      guard url.isFileURL, FileSystemUtilities.isReadableFile(self.appContext, url) else {
        throw CocoaError(.fileReadNoPermission)
      }
      guard self.preview == nil,
            let presenter = self.appContext?.utilities?.currentViewController(),
            presenter.view.window != nil, !presenter.isBeingDismissed else {
        throw CocoaError(.userCancelled)
      }
      let item = AttachmentSource(url: url)
      guard QLPreviewController.canPreview(item.url) else { return false }
      let controller = QLPreviewController()
      self.source = item
      self.preview = controller
      controller.dataSource = item
      presenter.present(controller, animated: !UIAccessibility.isReduceMotionEnabled)
      return true
    }
    .runOnQueue(.main)
  }
}
