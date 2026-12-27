import LXInterface
import Testing

@Test("LXInterface") func moduleName() {
    #expect(LXInterfaceModule.name == "LXInterface")
}

@Test("空窗口显示、隐藏和恢复不请求音源或音频资源")
func emptyLifecycle() {
    var model = MainWindowModel()
    #expect(model.state == .initial)
    #expect(model.requiredResources.isEmpty)
    model.hide()
    #expect(model.state == .initial)
    for _ in 0..<2 {
        model.show()
        #expect(model.state == .visible)
        #expect(!model.requiredResources.contains(.sourceHost))
        #expect(!model.requiredResources.contains(.audio))
        model.hide()
        #expect(model.state == .hidden)
        #expect(model.requiredResources.isEmpty)
    }
    model.show()
    #expect(model.state == .visible)
    model.terminate()
    #expect(model.state == .terminated)
    model.show()
    model.hide()
    #expect(model.state == .terminated)
    #expect(model.requiredResources.isEmpty)
}
