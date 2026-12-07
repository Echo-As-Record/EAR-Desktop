import CoreGraphics
import Foundation

enum MeetingProvider: String, Encodable {
    case tencent, feishu

    init?(bundleID: String) {
        switch bundleID {
        case "com.tencent.meeting": self = .tencent
        case "com.electron.lark": self = .feishu
        default: return nil
        }
    }

    func hasInMeetingLayout(identifier: String) -> Bool {
        self == .tencent && identifier.hasPrefix("QApplication.wemeet://page/inmeeting_revision.")
            && identifier.contains(".InMeetingLayoutContainerQtView:")
    }
}

struct MeetingMarkers: OptionSet {
    let rawValue: UInt8

    static let leave = Self(rawValue: 1 << 0)
    static let mic = Self(rawValue: 1 << 1)
    static let camera = Self(rawValue: 1 << 2)
    static let share = Self(rawValue: 1 << 3)
    static let participants = Self(rawValue: 1 << 4)
    static let info = Self(rawValue: 1 << 5)
    static let outsideMeeting = Self(rawValue: 1 << 6)
    static let inMeetingLayout = Self(rawValue: 1 << 7)

    func evidence(audio: ProcessAudioActivity = .inactive) -> MeetingEvidence {
        guard !contains(.outsideMeeting) else { return .none }
        if contains(.inMeetingLayout) { return .strong }
        guard contains(.leave) else { return .none }
        let toolbarCount = [Self.camera, .share, .participants].filter { contains($0) }.count
        let hasMeetingToolbar = contains(.share) || contains(.participants)
        if contains(.mic), toolbarCount >= 2 { return .strong }
        if contains(.info), hasMeetingToolbar, contains(.mic) || toolbarCount >= 2 || audio.input || audio.output {
            return .strong
        }
        return contains(.info) || hasMeetingToolbar ? .continuation : .none
    }

    var inMeeting: Bool { evidence() == .strong }

    static func marker(for label: String, provider: MeetingProvider) -> Self? {
        let label = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch label {
        case "离开会议", "離開會議", "结束会议", "結束會議", "全员结束会议", "全員結束會議", "leave meeting", "end meeting", "end meeting for all":
            return .leave
        case "会议信息", "會議信息", "會議資訊", "查看会议信息", "顯示會議資訊", "meeting information", "meeting info", "view meeting information", "show meeting information":
            return .info
        case "加入会议", "加入會議", "入会预览", "入會預覽", "加入会议预览", "加入會議預覽", "离开预览", "離開預覽", "join meeting", "meeting preview", "leave preview",
             "等候室", "等候室中", "离开等候室", "離開等候室", "退出等候室", "等待主持人", "正在等待主持人", "waiting room", "leave waiting room", "waiting for the host",
             "快速会议", "快速會議", "预定会议", "預定會議", "预约会议", "預約會議", "instant meeting", "schedule meeting",
             "音频测试", "音訊測試", "测试麦克风", "測試麥克風", "test audio", "test microphone":
            return .outsideMeeting
        case "静音", "靜音", "取消静音", "取消靜音", "解除静音", "解除靜音", "麦克风", "麥克風", "开启麦克风", "關閉麥克風", "打开麦克风", "打開麥克風", "关闭麦克风", "開啟麥克風", "mute", "unmute", "mute microphone", "unmute microphone", "microphone", "turn microphone on", "turn microphone off", "turn on microphone", "turn off microphone":
            return .mic
        case "摄像头", "攝像頭", "相機", "开启摄像头", "关闭摄像头", "打開攝像頭", "關閉攝像頭", "开启视频", "關閉視訊", "開啟視訊", "关闭视频", "camera", "start video", "stop video", "turn on camera", "turn off camera", "turn camera on", "turn camera off":
            return .camera
        case "共享屏幕", "共享螢幕", "分享螢幕", "开始共享", "開始共享", "结束共享", "停止共享", "結束共享", "share screen", "start sharing", "stop sharing", "screen share":
            return .share
        case "管理成员", "管理成員", "成员", "成員", "参会人", "參會人", "与会者", "與會者", "participants", "manage participants":
            return .participants
        case "离开", "離開", "leave":
            return provider == .feishu ? .leave : nil
        case "共享", "share":
            return provider == .feishu ? .share : nil
        default:
            if provider == .tencent,
               label.range(of: #"^(管理成员|管理成員|成员|成員|participants|manage participants)\s*[（(][0-9]{1,5}[）)]$"#, options: .regularExpression) != nil {
                return .participants
            }
            return nil
        }
    }
}

enum MeetingEvidence { case none, continuation, strong }

struct ProcessAudioActivity {
    let input: Bool
    let output: Bool

    static let inactive = Self(input: false, output: false)
}

struct MeetingWindow {
    let id: UInt32
    let pid: Int32
    let frame: CGRect
}

func matchMeetingWindow(pid: Int32, frame: CGRect, windows: [MeetingWindow]) -> UInt32? {
    guard frame.width > 0, frame.height > 0 else { return nil }
    let candidates = windows.filter { candidate in
        let other = candidate.frame
        return candidate.pid == pid && abs(frame.minX - other.minX) <= 2 && abs(frame.minY - other.minY) <= 2
            && abs(frame.width - other.width) <= 2 && abs(frame.height - other.height) <= 2
    }
    return candidates.count == 1 ? candidates[0].id : nil
}
