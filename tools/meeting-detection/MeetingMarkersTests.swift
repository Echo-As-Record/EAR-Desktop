import CoreGraphics
import Foundation

@main
enum MeetingMarkersTests {
    static func main() {
        func marks(_ labels: [String], provider: MeetingProvider) -> MeetingMarkers {
            labels.reduce(into: MeetingMarkers()) { result, label in
                if let marker = MeetingMarkers.marker(for: label, provider: provider) { result.insert(marker) }
            }
        }

        precondition(MeetingProvider(bundleID: "com.tencent.meeting") == .tencent)
        precondition(MeetingProvider(bundleID: "com.electron.lark") == .feishu)
        precondition(MeetingProvider(bundleID: "org.example.meeting") == nil)

        let inMeetingRoute = "QApplication.wemeet://page/inmeeting_revision.DialogWidget.MainWidget"
        let inMeetingContainer = "NXQtViewRoot:123.NXQtWindow:456.InMeetingLayoutContainerQtView:789"
        let audioLayout = "\(inMeetingRoute).\(inMeetingContainer).MeetingMainContainerContribute"
            + ".AudioGridWidget.PureAudioWidget.SpeakingMembersStatic"
        precondition(MeetingProvider.tencent.hasInMeetingLayout(identifier: audioLayout))
        precondition(MeetingProvider.tencent.hasInMeetingLayout(identifier: "\(inMeetingRoute).\(inMeetingContainer)"))
        precondition(!MeetingProvider.feishu.hasInMeetingLayout(identifier: audioLayout))
        precondition(!MeetingProvider.tencent.hasInMeetingLayout(identifier: inMeetingRoute))
        precondition(!MeetingProvider.tencent.hasInMeetingLayout(identifier: "QApplication.wemeet://page/homepage.MainWidget"))
        precondition(!MeetingProvider.tencent.hasInMeetingLayout(identifier: "QApplication.wemeet://page/premeeting.\(inMeetingContainer)"))
        precondition(!MeetingProvider.tencent.hasInMeetingLayout(identifier: "\(inMeetingRoute).OtherInMeetingLayoutContainerQtView:789"))
        precondition(MeetingMarkers.inMeetingLayout.evidence() == .strong)
        precondition(MeetingMarkers([.inMeetingLayout, .outsideMeeting]).evidence() == .none)

        precondition(marks(["结束会议", "取消静音", "开启视频", "共享屏幕"], provider: .tencent).inMeeting)
        precondition(marks(["离开会议", "静音", "管理成员", "结束共享"], provider: .tencent).inMeeting)
        precondition(marks(["离开会议", "解除静音", "管理成员(2)", "共享屏幕"], provider: .tencent).inMeeting)
        precondition(marks(["结束会议", "解除靜音", "管理成員（25）", "開啟視訊"], provider: .tencent).inMeeting)
        precondition(marks(["Leave", "Unmute microphone", "Camera", "Participants"], provider: .feishu).inMeeting)
        precondition(marks(["離開", "麥克風", "攝像頭", "參會人"], provider: .feishu).inMeeting)
        precondition(!marks(["腾讯会议"], provider: .tencent).inMeeting)
        precondition(!marks(["Leave", "Mute", "Camera", "Participants"], provider: .tencent).inMeeting)
        precondition(!marks(["加入会议", "取消静音", "开启视频", "离开等候室"], provider: .tencent).inMeeting)
        precondition(!marks(["加入会议", "解除静音", "开启视频", "管理成员(2)"], provider: .tencent).inMeeting)
        precondition(!marks(["离开会议", "解除静音", "开启视频", "管理成员(预览)"], provider: .tencent).inMeeting)
        precondition(!marks(["Join meeting", "Start video", "Unmute", "Leave preview"], provider: .feishu).inMeeting)
        precondition(!marks(["Leave meeting", "Unmute", "Start video"], provider: .feishu).inMeeting)
        precondition(!marks(["End meeting", "End meeting for all", "Microphone", "Mute", "Unmute", "Camera"], provider: .tencent).inMeeting)

        let input = ProcessAudioActivity(input: true, output: false)
        let output = ProcessAudioActivity(input: false, output: true)
        let audio = ProcessAudioActivity(input: true, output: true)
        precondition(MeetingMarkers().evidence(audio: audio) == .none)
        precondition(marks(["会议信息", "管理成员", "解除静音"], provider: .tencent).evidence(audio: audio) == .none)
        precondition(!marks(["会议信息：示例会议", "复制会议号"], provider: .tencent).contains(.info))
        precondition(marks(["查看会议信息"], provider: .tencent).contains(.info))
        precondition(marks(["顯示會議資訊"], provider: .feishu).contains(.info))
        precondition(marks(["结束会议", "共享屏幕", "查看详情", "会议详情"], provider: .tencent).evidence(audio: audio) != .strong)
        precondition(marks(["结束会议", "会议信息", "共享屏幕", "快速会议", "预定会议"], provider: .tencent).evidence(audio: audio) == .none)
        precondition(marks(["离开会议", "会议信息", "静音", "开启视频", "共享屏幕", "离开等候室"], provider: .tencent).evidence(audio: audio) == .none)
        precondition(marks(["End meeting", "Meeting info", "Camera", "Participants", "Mute", "Meeting preview"], provider: .feishu).evidence(audio: audio) == .none)
        precondition(marks(["结束会议", "会议信息", "麦克风", "测试麦克风"], provider: .tencent).evidence(audio: audio) == .none)

        let sparseTencent = marks(["离开会议", "会议信息", "管理成员(2)"], provider: .tencent)
        precondition(sparseTencent.evidence() == .continuation)
        precondition(sparseTencent.evidence(audio: input) == .strong)
        precondition(sparseTencent.evidence(audio: output) == .strong)
        precondition(marks(["结束会议", "会议信息"], provider: .tencent).evidence(audio: audio) == .continuation)
        precondition(marks(["结束会议", "管理成员(2)"], provider: .tencent).evidence(audio: audio) == .continuation)
        precondition(marks(["结束会议", "会议信息", "管理成员(2)", "解除静音"], provider: .tencent).evidence() == .strong)
        precondition(marks(["Leave", "Meeting info", "Camera", "Participants"], provider: .feishu).evidence() == .strong)
        precondition(marks(["Leave", "Meeting info", "Camera"], provider: .feishu).evidence(audio: input) == .continuation)

        let frame = CGRect(x: 50, y: 100, width: 800, height: 650)
        let meeting = MeetingWindow(id: 10, pid: 42, frame: frame)
        let otherApp = MeetingWindow(id: 20, pid: 77, frame: frame)
        let otherWindow = MeetingWindow(id: 30, pid: 42, frame: frame.offsetBy(dx: 90, dy: 0))
        precondition(matchMeetingWindow(pid: 42, frame: frame, windows: [meeting, otherApp, otherWindow]) == meeting.id)
        precondition(matchMeetingWindow(pid: 42, frame: frame.offsetBy(dx: 1, dy: -1), windows: [meeting]) == meeting.id)
        precondition(matchMeetingWindow(pid: 42, frame: frame, windows: [otherApp, otherWindow]) == nil)
        precondition(matchMeetingWindow(pid: 42, frame: frame, windows: [meeting, MeetingWindow(id: 40, pid: 42, frame: frame)]) == nil)
        precondition(matchMeetingWindow(pid: 42, frame: .zero, windows: [meeting]) == nil)
        print("Synthetic meeting evidence, process-audio corroboration, preview rejection and unique window matching passed.")
    }
}
