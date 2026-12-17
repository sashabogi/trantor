// Only inspect the candidate PID. AX and CGDisplayBounds both use global top-left points.
import AppKit
import ApplicationServices

func fail(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason + "\n").utf8))
    exit(1)
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success else { return nil }
    return result
}

func rect(_ element: AXUIElement) -> CGRect {
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard let p = attribute(element, "AXPosition"), let s = attribute(element, "AXSize"),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
          AXValueGetValue(p as! AXValue, .cgPoint, &origin),
          AXValueGetValue(s as! AXValue, .cgSize, &size) else { fail("AX frame unavailable") }
    return CGRect(origin: origin, size: size)
}

func frame(_ r: CGRect) -> [String: CGFloat] {
    ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height]
}

// Stop at the WKWebView's web area. Page content (including iframes) is not a native sibling.
func webAreas(_ element: AXUIElement) -> [[String: CGFloat]] {
    guard let role = attribute(element, "AXRole") as? String else { fail("AX role unavailable") }
    if role == "AXWebArea" { return [frame(rect(element))] }
    let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
    return children.flatMap(webAreas)
}

let displays = NSScreen.screens.compactMap { screen -> [String: CGFloat]? in
    guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
    var display = frame(CGDisplayBounds(id.uint32Value))
    display["scale"] = screen.backingScaleFactor
    return display
}
var result: [String: Any] = ["displays": displays]
if let arg = CommandLine.arguments.dropFirst().first {
    guard let pid = Int32(arg), pid > 0 else { fail("Expected a child PID") }
    guard AXIsProcessTrusted() else { fail("Accessibility access required for the drill runner") }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    guard let windows = attribute(app, "AXWindows") as? [AXUIElement],
          let window = windows.first(where: { attribute($0, "AXSubrole") as? String == "AXStandardWindow" }),
          let fullscreen = attribute(window, "AXFullScreen") as? Bool else { fail("Candidate window unavailable") }
    result["window"] = frame(rect(window))
    result["fullscreen"] = fullscreen
    result["webviews"] = webAreas(window)
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
