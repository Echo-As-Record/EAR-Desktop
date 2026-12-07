import AppKit
import ApplicationServices
import CoreAudio
import CoreGraphics

private struct Meeting: Encodable {
    let provider: MeetingProvider
    let pid: Int32
    let windowId: UInt32?
}

private struct ProbeResult: Encodable {
    let state: String
    let meeting: Meeting?
    var continuation: Meeting? = nil
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func elements(_ element: AXUIElement, key: String, limit: Int) -> [AXUIElement] {
    var count: CFIndex = 0
    guard AXUIElementGetAttributeValueCount(element, key as CFString, &count) == .success, count > 0 else { return [] }
    var values: CFArray?
    guard AXUIElementCopyAttributeValues(element, key as CFString, 0, min(count, limit), &values) == .success else { return [] }
    return values as? [AXUIElement] ?? []
}

private let controlRoles = Set(["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXToggle"])
private let excludedRoles = Set(["AXWebArea", "AXList", "AXTable", "AXOutline", "AXTextField", "AXTextArea",
                                 "AXMenu", "AXMenuBar", "AXSheet", "AXPopover", "AXDrawer",
                                 "AXStaticText", "AXHeading", "AXImage", "AXLink"])

private func controls(_ window: AXUIElement, provider: MeetingProvider) -> MeetingMarkers {
    var markers: MeetingMarkers = []
    var remaining = [window][...]
    var visited = 0
    let budget = 240
    while let node = remaining.popFirst(), visited < budget {
        visited += 1
        guard let role = attribute(node, kAXRoleAttribute) as? String else { continue }
        // Tencent's compact toolbar can be absent from AX while the call layout is present.
        if provider == .tencent, role == kAXStaticTextRole, !markers.contains(.inMeetingLayout),
           let identifier = attribute(node, kAXIdentifierAttribute) as? String, provider.hasInMeetingLayout(identifier: identifier) {
            markers.insert(.inMeetingLayout)
        }
        guard !excludedRoles.contains(role) else { continue }
        if controlRoles.contains(role) {
            let keys = [kAXEnabledAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
            var attributes: CFArray?
            let result = AXUIElementCopyMultipleAttributeValues(node, keys as CFArray, [], &attributes)
            let values: [Any?]
            if result == .success, let batch = attributes as? [Any], batch.count == keys.count {
                values = batch
            } else {
                values = keys.map { attribute(node, $0) }
            }
            let found = values.dropFirst().compactMap { value in
                (value as? String).flatMap { MeetingMarkers.marker(for: $0, provider: provider) }
            }
            if found.contains(.outsideMeeting) { return .outsideMeeting }
            if values[0] as? Bool != false, let marker = found.first { markers.insert(marker) }
        } else {
            let slots = min(80, budget - visited - remaining.count)
            if slots > 0 { remaining.append(contentsOf: elements(node, key: kAXChildrenAttribute, limit: slots)) }
        }
    }
    return markers
}

private func processAudioActivity(for pid: pid_t) -> ProcessAudioActivity {
    guard #available(macOS 14.2, *) else { return .inactive }
    var target = pid
    var process = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let translated = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                                                  UInt32(MemoryLayout<pid_t>.size), &target, &size, &process)
    guard translated == noErr, size == MemoryLayout<AudioObjectID>.size, process != kAudioObjectUnknown else { return .inactive }

    func running(_ selector: AudioObjectPropertySelector) -> Bool {
        var property = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
        var flag: UInt32 = 0
        var bytes = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(process, &property, 0, nil, &bytes, &flag) == noErr
            && bytes == MemoryLayout<UInt32>.size && flag == 1
    }
    return ProcessAudioActivity(input: running(kAudioProcessPropertyIsRunningInput), output: running(kAudioProcessPropertyIsRunningOutput))
}

private func frame(of window: AXUIElement) -> CGRect? {
    guard let position = attribute(window, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let size = attribute(window, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var extent = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
          AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
    return CGRect(origin: point, size: extent)
}

private func graphicsWindows(for pid: Int32) -> [MeetingWindow] {
    let entries = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return entries.compactMap { entry in
        guard entry[kCGWindowOwnerPID as String] as? Int32 == pid,
              entry[kCGWindowLayer as String] as? Int == 0,
              let id = entry[kCGWindowNumber as String] as? UInt32, id > 0,
              let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
        return MeetingWindow(id: id, pid: pid, frame: frame)
    }
}

private func probe(prompt: Bool, allowed: [MeetingProvider]) -> ProbeResult {
    guard !allowed.isEmpty else { return ProbeResult(state: "ready", meeting: nil) }
    let trusted = prompt ? AXIsProcessTrustedWithOptions([
        kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true,
    ] as CFDictionary) : AXIsProcessTrusted()
    guard trusted else { return ProbeResult(state: "permission_required", meeting: nil) }

    var meeting: Meeting?
    var continuation: Meeting?
    var continuationCount = 0
    for application in NSWorkspace.shared.runningApplications {
        guard let bundleID = application.bundleIdentifier, let provider = MeetingProvider(bundleID: bundleID),
              allowed.contains(provider), !application.isTerminated else { continue }
        let pid = application.processIdentifier
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 0.18)
        var audio: ProcessAudioActivity?
        for window in elements(axApp, key: kAXWindowsAttribute, limit: 12) {
            let markers = controls(window, provider: provider)
            var evidence = markers.evidence()
            guard evidence != .none else { continue }
            if evidence == .continuation, markers.contains(.info), markers.contains(.share) || markers.contains(.participants) {
                if audio == nil { audio = processAudioActivity(for: pid) }
                evidence = markers.evidence(audio: audio ?? .inactive)
            }
            let windowId = frame(of: window).flatMap { matchMeetingWindow(pid: pid, frame: $0, windows: graphicsWindows(for: pid)) }
            if evidence == .strong {
                if let previous = meeting {
                    // Same application and call state can prompt without guessing the recording window.
                    guard previous.provider == provider, previous.pid == pid else { return ProbeResult(state: "ready", meeting: nil) }
                    meeting = Meeting(provider: provider, pid: pid, windowId: nil)
                } else {
                    meeting = Meeting(provider: provider, pid: pid, windowId: windowId)
                }
            } else {
                continuationCount += 1
                if windowId != nil { continuation = Meeting(provider: provider, pid: pid, windowId: windowId) }
            }
        }
    }
    return ProbeResult(state: "ready", meeting: meeting, continuation: meeting == nil && continuationCount == 1 ? continuation : nil)
}

private let arguments = CommandLine.arguments.dropFirst()
private let enabledProviders: [MeetingProvider] = [arguments.contains("--tencent") ? .tencent : nil,
                                                 arguments.contains("--feishu") ? .feishu : nil].compactMap { $0 }
private let result = probe(prompt: arguments.contains("--request-permission"), allowed: enabledProviders)
if let json = try? JSONEncoder().encode(result) {
    FileHandle.standardOutput.write(json)
}
