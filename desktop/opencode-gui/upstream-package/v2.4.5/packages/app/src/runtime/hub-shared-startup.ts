import { readHubUserKey } from "../hub-storage"
import { installHubStartup } from "./hub-startup"

const query = new URLSearchParams(location.search)
if (window.origin === "null" && query.get("hubShared") === "1" && readHubUserKey(location.search)) {
  installHubStartup(query.get("hubBridgeToken") ?? "", true)
}
