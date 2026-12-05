// Uses the shared accessibility driver; no private app storage or credentials.
let grokTitle = "Grok Bot"
let receiptID = try! NSRegularExpression(pattern: #"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"#, options: .caseInsensitive)
func grokText(_ e: AXUIElement) -> String {
  let shown = value(e)
  return (shown.isEmpty ? name(e) : shown).trimmingCharacters(in: .whitespacesAndNewlines)
}
func grokParent(_ e: AXUIElement) -> AXUIElement? { attr(e, "AXParent") as! AXUIElement? }
func grokWithinClass(_ e: AXUIElement, _ target: String) -> Bool {
  var node: AXUIElement? = e
  for _ in 0..<12 {
    guard let current = node else { break }
    if classes(current).contains(target) { return true }
    node = grokParent(current)
  }
  return false
}
func grokSidebarRows() -> [(row: AXUIElement, title: String)] {
  guard let side = find("grokSidebar") else { return [] }
  return within(side, { role($0) == "AXButton" }).compactMap { row in
    // A newly created, empty group has an accessible button name but no text children.
    let label = within(row, { role($0) == "AXStaticText" }).first.map(grokText) ?? name(row).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty else { return nil }
    return (row, label)
  }
}
func grokCurrent() -> String { find("grokHeading").map(name) ?? "" }
func grokChatDrawn(_ title: String) -> Bool {
  guard grokCurrent() == title, let history = find("grokHistory") else { return false }
  var ancestor = grokParent(history)
  for _ in 0..<6 {
    guard let box = ancestor else { break }
    if attr(box, "AXSubrole") as? String == "AXLandmarkMain" { return name(box) == title }
    ancestor = grokParent(box)
  }
  return false
}
func grokEnsureSidebar() -> Bool {
  if find("grokSidebar") != nil { return true }
  if let close = find("grokSettingsClose") {
    _ = act(close, kAXPressAction as String)
    if until(1.2, { find("grokSidebar") != nil }) { return true }
  }
  let windows = attr(appRoot, "AXWindows") as? [AXUIElement] ?? []
  if windows.isEmpty, let bundleURL = app.bundleURL {
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = false
    NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg, completionHandler: nil)
    if until(1.8, { find("grokSidebar") != nil }) { return true }
  }
  if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != app.processIdentifier, beforeExit == nil {
    beforeExit = { front.activate(options: []); return nil }
  }
  app.activate(options: [.activateIgnoringOtherApps])
  for win in (attr(appRoot, "AXWindows") as? [AXUIElement] ?? []) {
    if attr(win, "AXMinimized") as? Bool == true {
      AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    }
  }
  stale()
  return until(1.8, { find("grokSidebar") != nil })
}
func grokClickElement(_ element: AXUIElement) {
  guard let posVal = attr(element, "AXPosition"), let sizeVal = attr(element, "AXSize") else { return }
  var pt = CGPoint.zero, sz = CGSize.zero
  guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
        AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz),
        sz.width > 4, sz.height > 4 else { return }
  let center = CGPoint(x: pt.x + sz.width / 2, y: pt.y + sz.height / 2)
  let saved = CGEvent(source: nil)?.location
  if let src = CGEventSource(stateID: .hidSystemState) {
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: center, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(35_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: center, mouseButton: .left)?.post(tap: .cghidEventTap)
    if let saved {
      usleep(20_000)
      CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: saved, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
    stale()
  }
}
func grokOpen(_ title: String, activate: Bool) -> Bool {
  if activate { _ = grokEnsureSidebar() }
  let matches = grokSidebarRows().filter { $0.title == title }
  guard matches.count == 1, let match = matches.first else { return false }
  if grokChatDrawn(title) { return true }
  guard activate else { return false }
  // 1) Try silent background switch first (scroll row into view + AXPress).
  _ = act(match.row, "AXScrollToVisible")
  stale()
  if let fresh = grokSidebarRows().first(where: { $0.title == title }) {
    _ = act(fresh.row, kAXPressAction as String)
  }
  if until(1.4, { grokChatDrawn(title) }) {
    wait(0.2)
    return grokChatDrawn(title)
  }
  // 2) Fallback: Electron/Chromium often defers sidebar clicks or AX paint while unfocused in background.
  //    Briefly activate Grok Bot and restore the user's frontmost app via beforeExit.
  if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != app.processIdentifier, beforeExit == nil {
    beforeExit = { front.activate(options: []); return nil }
  }
  app.activate(options: [.activateIgnoringOtherApps])
  wait(0.25)
  if grokChatDrawn(title) { return true }
  if let fresh = grokSidebarRows().first(where: { $0.title == title }) {
    _ = act(fresh.row, "AXScrollToVisible")
    wait(0.1)
    _ = act(fresh.row, kAXPressAction as String)
    if !until(1.6, { grokChatDrawn(title) }) {
      if let again = grokSidebarRows().first(where: { $0.title == title }) {
        grokClickElement(again.row)
      }
    }
  }
  guard until(3.5, { grokChatDrawn(title) }) else { return false }
  wait(0.2)
  return grokChatDrawn(title)
}
func grokIsWorkingText(_ text: String) -> Bool {
  let lower = text.lowercased()
  if settings("workingLabels").contains(lower) { return true }
  return lower.count <= 80 && settings("workingSuffixes").contains { lower.count > $0.count && lower.hasSuffix($0) }
}
func grokNormalize(_ text: String) -> String {
  let invisible: Set<Character> = ["\u{200B}", "\u{200C}", "\u{200D}", "\u{FEFF}", "\u{00AD}"]
  let cleaned = String(text.filter { !invisible.contains($0) })
  return cleaned.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}
func grokComposerMatches(_ expected: String) -> Bool {
  guard let editor = find("grokComposer") else { return false }
  return grokNormalize(value(editor)) == expected
}
func grokSendButton(_ title: String) -> AXUIElement? {
  if let btn = find("grokSend"), (attr(btn, "AXEnabled") as? Bool ?? true) { return btn }
  if let pane = grokChatPane(title) {
    let labels = Set(settings("sendButtons"))
    let hits = within(pane) { role($0) == "AXButton" && labels.contains(name($0)) && (attr($0, "AXEnabled") as? Bool ?? true) }
    if hits.count == 1 { return hits.first }
  }
  return nil
}
func grokClearOwnDraft(_ expected: String) {
  guard let editor = find("grokComposer"), holdsText(editor) else { return }
  let current = grokNormalize(value(editor))
  if current == expected || expected.hasPrefix(current) {
    setValue(editor, "")
    wait(0.15)
    if let again = find("grokComposer"), holdsText(again) {
      let leftover = grokNormalize(value(again))
      if leftover == expected || expected.hasPrefix(leftover) {
        insert(again, "")
      }
    }
  }
}
func grokOffline() -> Bool {
  let labels = Set(settings("offlineLabels"))
  return first { role($0) == "AXStaticText" && labels.contains(grokText($0)) } != nil
}
func grokChatPane(_ title: String) -> AXUIElement? {
  guard grokChatDrawn(title), let history = find("grokHistory") else { return nil }
  var node = grokParent(history)
  for _ in 0..<6 {
    guard let pane = node else { break }
    if attr(pane, "AXSubrole") as? String == "AXLandmarkMain", name(pane) == title { return pane }
    node = grokParent(pane)
  }
  return nil
}
func grokStopControl(_ title: String) -> AXUIElement? {
  guard let pane = grokChatPane(title), !grokOffline() else { return nil }
  let buttons = within(pane) { role($0) == "AXButton" && settings("stopButtons").contains(name($0)) && (attr($0,"AXEnabled") as? Bool ?? true) }
  return buttons.count == 1 ? buttons.first : nil
}
func grokReadText(_ root: AXUIElement) -> String {
  let text = within(root) { role($0) == "AXStaticText" }.map(grokText).filter { !$0.isEmpty }
  return text.joined(separator: "\n")
}
func grokRowSpeaker(_ message: AXUIElement) -> String? {
  var possible = grokParent(message)
  for _ in 0..<7 {
    guard let row = possible else { break }
    if classes(row).contains("sand-transcript-row") {
      let label = name(row)
      if let stamp = label.range(of: #"\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s+[AP]M)?$"#, options: [.regularExpression, .caseInsensitive]) {
        return String(label[..<stamp.lowerBound])
      }
      return nil
    }
    possible = grokParent(row)
  }
  return nil
}
func grokChatMessages() -> [[String: Any]] {
  guard let chat = find("grokHistory") else { return [] }
  let own = Set(settings("userLabels"))
  return within(chat) { classes($0).contains("sand-message") }.suffix(85).compactMap { message in
    let prose = within(message, { classes($0).contains("sand-message-prose") }).first
    let bodyNodes = Set(prose.map { within($0) { _ in true } } ?? [])
    let labels = within(message, { role($0) == "AXStaticText" && !bodyNodes.contains($0) }).map(grokText)
    guard let author = grokRowSpeaker(message) ?? labels.first, !author.isEmpty else { return nil }
    let words = labels.first == author ? Array(labels.dropFirst()) : labels
    var text = prose.map(grokReadText) ?? words.joined(separator: "\n")
    if text.isEmpty, name(message).hasPrefix(author + " ") {
      text = String(name(message).dropFirst(author.count + 1))
    }
    guard !text.isEmpty else { return nil }
    return ["author": String(author.prefix(120)), "user": own.contains(author), "text": String(text.prefix(32000))]
  }
}
func grokPrimaryChat() -> AXUIElement? {
  return grokChatDrawn(grokTitle) ? find("grokHistory") : nil
}
func grokMessages(_ ids: Set<String>) -> [String] {
  guard !ids.isEmpty, let chat = grokPrimaryChat() else { return [] }
  return within(chat) { classes($0).contains("sand-message") }.suffix(45).compactMap { message in
    guard let prose = within(message, { classes($0).contains("sand-message-prose") }).first else { return nil }
    let parts = within(prose) { ["AXStaticText", "AXLink"].contains(role($0)) }.map(grokText)
    let body = parts.filter { !$0.isEmpty }.joined(separator: "\n")
    let ns = body as NSString
    let matched = receiptID.matches(in: body, range: NSRange(location: 0, length: ns.length))
    guard matched.contains(where: { ids.contains(ns.substring(with: $0.range).lowercased()) }) else { return nil }
    // The sender label must live outside the prose, so quoting "Grok Bot" in a user's message cannot match.
    let proseNodes = Set(within(prose) { _ in true })
    guard within(message, { role($0) == "AXStaticText" && !proseNodes.contains($0) && grokText($0) == grokTitle }).count == 1 else { return nil }
    // Preserve the receipt marker even if the user asked for a long response.
    if body.count <= 12000 { return body }
    return String(body.prefix(9000)) + "\n…\n" + String(body.suffix(3000))
  }
}
func grokQuota() -> [String: Any]? {
  guard find("grokUsagePane") != nil else { return nil }
  guard let meter = first({ e in
    let summary = (attr(e, "AXDescription") as? String ?? name(e)).lowercased()
    return ["AXProgressIndicator", "AXLevelIndicator"].contains(role(e))
      && settings("weeklyLabels").contains { summary.contains($0) }
  }), let used = (attr(meter, "AXValue") as? NSNumber)?.doubleValue, (0...100).contains(used) else { return nil }
  var scope = grokParent(meter)
  var reset: String?
  for _ in 0..<3 {
    guard let group = scope, reset == nil else { break }
    reset = within(group) { role($0) == "AXStaticText" }.map(grokText).first { text in
      text.count < 90 && settings("resetWords").contains { text.lowercased().contains($0) }
    }
    scope = grokParent(group)
  }
  var data: [String: Any] = ["usedPercent": used]
  if let reset { data["resetLabel"] = reset }
  return data
}
func grokOpenSettings() {
  // Direct the shortcut to Grok only; never activate it or type into the foreground app.
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: CGEventSource(stateID: .hidSystemState), virtualKey: 43, keyDown: down)
    event?.flags = .maskCommand
    event?.postToPid(app.processIdentifier)
  }
}

switch args.first {
case "list-chats":
  guard grokEnsureSidebar() else { fail("no_sidebar", "Grok 的会话列表未打开") }
  let chats = grokSidebarRows()
  out(["ok": true, "chats": chats.map { $0.title }, "pinned": chats.filter { grokWithinClass($0.row, "sand-pinned-grid") }.map { $0.title }])
case "grok-chat-read", "grok-chat-peek":
  let title = stdinText()
  guard grokOpen(title, activate: args.first == "grok-chat-read") else {
    fail("wrong_chat", "无法确认所选 Grok 会话，请刷新会话列表")
  }
  let canStop = grokStopControl(title) != nil
  let working = grokChatPane(title).map { pane in within(pane) { role($0) == "AXStaticText" && grokIsWorkingText(grokText($0)) }.first != nil } ?? false
  out(["ok": true, "messages": grokChatMessages(), "offline": grokOffline(), "running": canStop || working, "canStop": canStop])
case "grok-chat-stop":
  struct GrokStopInput: Decodable { let title: String; let prompt: String }
  guard let data = stdinText().data(using: .utf8), let input = try? JSONDecoder().decode(GrokStopInput.self, from: data),
        grokOpen(input.title, activate: false), let stop = grokStopControl(input.title) else {
    fail("no_stop", "没有找到当前 Grok 会话可确认的停止按钮")
  }
  func words(_ text: String) -> String { text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ") }
  let prompt = grokChatMessages().last { $0["user"] as? Bool == true }?["text"] as? String
  guard let prompt, !input.prompt.isEmpty, words(prompt) == words(input.prompt), grokChatDrawn(input.title) else {
    fail("changed_turn", "当前执行轮次已变化，请刷新后再停止")
  }
  guard act(stop, kAXPressAction as String) == .success else { fail("not_stopped", "Grok 没有确认收到停止请求") }
  out(["ok": true, "pending": true])
case "grok-chat-send":
  struct GrokSendInput: Decodable { let title: String; let prompt: String }
  guard let raw = stdinText().data(using: .utf8), let input = try? JSONDecoder().decode(GrokSendInput.self, from: raw),
        !input.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { fail("input", "缺少任务内容") }
  guard grokOpen(input.title, activate: true), until(3.0, { !grokOffline() }) else {
    out([
      "ok": false,
      "code": "wrong_chat",
      "error": "无法确认所选 Grok 会话在线，消息未发出",
      "diag": ["target": input.title, "current": grokCurrent(), "offline": grokOffline(), "onScreen": onScreen()],
    ])
  }
  guard let box = find("grokComposer"), !holdsText(box) else {
    fail("draft_exists", "Grok 原应用有未发送的草稿，消息未发出")
  }
  anchor = box
  let expected = grokNormalize(input.prompt)
  let before = grokChatMessages().filter { $0["user"] as? Bool == true && grokNormalize($0["text"] as? String ?? "") == expected }.count
  let ready: () -> Bool = { grokComposerMatches(expected) && grokSendButton(input.title) != nil }
  insert(box, input.prompt)
  if !until(1.2, ready) {
    if let editor = find("grokComposer") {
      act(editor, "AXScrollToVisible")
      stale()
      if !grokComposerMatches(expected) {
        setValue(editor, input.prompt)
      } else {
        focus(editor)
      }
    }
  }
  if !until(1.2, ready) {
    // Electron/Chromium may defer React input & AX updates while Grok Bot sits unfocused in the background.
    // Briefly raise Grok Bot only on this fallback path, then immediately restore the user's active app via beforeExit.
    if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != app.processIdentifier {
      beforeExit = { front.activate(options: []); return nil }
    }
    app.activate(options: [.activateIgnoringOtherApps])
    wait(0.25)
    if let editor = find("grokComposer") {
      focus(editor)
      if !grokComposerMatches(expected) {
        insert(editor, input.prompt)
        if !until(0.6, { grokComposerMatches(expected) }) { setValue(editor, input.prompt) }
      }
    }
  }
  guard until(1.8, ready),
        grokOpen(input.title, activate: false), !grokOffline(), let send = grokSendButton(input.title) else {
    let hasBox = find("grokComposer") != nil
    let matched = grokComposerMatches(expected)
    let hasSend = grokSendButton(input.title) != nil
    let rawLen = find("grokComposer").map { grokNormalize(value($0)).count } ?? -1
    grokClearOwnDraft(expected)
    out([
      "ok": false,
      "code": "no_send",
      "error": "无法确认 Grok 原应用的输入内容，消息未发出",
      "diag": ["box": hasBox, "match": matched, "send": hasSend, "len": rawLen, "expected": expected.count, "onScreen": onScreen()],
    ])
  }
  let pressed = act(send, kAXPressAction as String)
  guard pressed == .success else {
    out(["ok": true, "delivery": "uncertain"])
  }
  let seen = until(4) {
    grokCurrent() == input.title && grokChatMessages().filter {
      $0["user"] as? Bool == true && grokNormalize($0["text"] as? String ?? "") == expected
    }.count > before
  }
  // Capture the new user message while the target is still confirmed, before another group can open.
  let observed = seen && grokChatDrawn(input.title) ? grokChatMessages().filter { $0["user"] as? Bool == true } : []
  out(["ok": true, "delivery": seen ? "sent" : "uncertain", "observed": observed])
case "receipts":
  let ids = Set(stdinText().split(separator: "\n").prefix(48).map { $0.lowercased() })
  guard grokPrimaryChat() != nil else { fail("no_primary", "请保持 Grok Bot 的主对话打开以同步回传") }
  // Never read a partial message as a final receipt while the Bot is still writing.
  let busy = first { e in
    grokIsWorkingText(grokText(e))
      || (role(e) == "AXButton" && settings("stopButtons").contains(name(e)))
  } != nil
  out(["ok": true, "messages": busy ? [] : grokMessages(ids)])
case "quota", "refresh-quota":
  if let quota = grokQuota() { out(["ok": true, "quota": quota]) }
  guard args.first == "refresh-quota" else { fail("no_quota", "尚未读取 Grok 本周额度") }
  let wasInSettings = find("grokUsagePane") != nil
  if !wasInSettings {
    grokOpenSettings()
    guard until(3, { find("grokUsagePane") != nil }) else {
      fail("no_settings", "无法打开 Grok 用量面板，请确认桌面应用保持运行")
    }
    beforeExit = {
      if let closeButton = find("grokSettingsClose") { press(closeButton) }
      return nil
    }
  }
  if let pane = find("grokUsagePane") { press(pane) }
  var quota: [String: Any]?
  _ = until(5) { quota = grokQuota(); return quota != nil }
  guard let quota else { fail("no_quota", "Grok 的当前用量页面未返回每周剩余额度") }
  out(["ok": true, "quota": quota])
default:
  fail("usage", "未知的 Grok 桌面读取命令")
}
