import Foundation
import IOKit.pwr_mgt
import Security

// JAI's wake helper: a launchd daemon that runs as root, registered by JAI through SMAppService (io.tntfx.jai.wake.plist) and approved
// once by an admin in System Settings > Login Items. Only root may schedule a wake (IOPMSchedulePowerEvent), so JAI asks this daemon to.
// It accepts only JAI's own client (`jai-wake`, same team), schedules and cancels only the wakes it made, and exits when idle; launchd
// starts it again on the next connection.

/** The team that signed this daemon, from its own signature. None (ad hoc, unsigned) means no caller can be checked. */
func ownTeam() -> String? {
  var code: SecCode?
  guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
  var staticCode: SecStaticCode?
  guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
  var info: CFDictionary?
  guard
    SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
    let dictionary = info as? [String: Any],
    let team = dictionary[kSecCodeInfoTeamIdentifier as String] as? String,
    team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil
  else { return nil }
  return team
}

/** When something last happened; the daemon exits after 30 s without a call. */
var lastActivity = Date()
let activity = DispatchQueue(label: "io.tntfx.jai.wake.activity")
func touch() { activity.sync { lastActivity = Date() } }

func ownEvents() -> [(time: Date, type: String)] {
  guard let events = IOPMCopyScheduledPowerEvents()?.takeRetainedValue() as? [[String: Any]] else { return [] }
  return events.compactMap { event in
    guard (event[kIOPMPowerEventAppNameKey] as? String) == wakeEventOwner,
      let time = event[kIOPMPowerEventTimeKey] as? Date,
      let type = event[kIOPMPowerEventTypeKey] as? String
    else { return nil }
    return (time, type)
  }
}

final class WakeService: NSObject, JAIWakeProtocol {
  func setWakes(_ times: [String], reply: @escaping (Int, String?) -> Void) {
    touch()
    defer { touch() }
    if times.count > 1024 { return reply(0, "Too many wake times.") }
    var dates: [Date] = []
    for text in times {
      guard let date = parseISOTime(text) else { return reply(0, "\"\(text.prefix(40))\" is not a time.") }
      dates.append(date)
    }
    let now = Date()
    let horizon = now.addingTimeInterval(wakeHorizonDays * 86_400)
    let wanted = Array(
      Set(dates.map { $0.timeIntervalSince1970.rounded(.down) }).map { Date(timeIntervalSince1970: $0) }
        .filter { $0 > now && $0 <= horizon }.sorted().prefix(wakeLimit))
    for event in ownEvents() {
      _ = IOPMCancelScheduledPowerEvent(event.time as CFDate, wakeEventOwner as CFString, event.type as CFString)
    }
    var scheduled = 0
    var failure: String?
    for date in wanted {
      let result = IOPMSchedulePowerEvent(date as CFDate, wakeEventOwner as CFString, kIOPMAutoWake as CFString)
      if result == kIOReturnSuccess { scheduled += 1 } else if failure == nil {
        failure = "macOS refused a wake at \(isoTime(date)) (\(String(format: "0x%08x", result)))."
      }
    }
    reply(scheduled, failure)
  }

  func listWakes(reply: @escaping ([String]) -> Void) {
    touch()
    reply(ownEvents().map { isoTime($0.time) }.sorted())
  }
}

final class Listener: NSObject, NSXPCListenerDelegate {
  let accepting: Bool
  init(accepting: Bool) { self.accepting = accepting }
  func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
    touch()
    guard accepting else { return false }
    connection.exportedInterface = NSXPCInterface(with: JAIWakeProtocol.self)
    connection.exportedObject = WakeService()
    connection.resume()
    return true
  }
}

@main
struct WakeDaemon {
  static func main() {
    let listener = NSXPCListener(machServiceName: wakeServiceName)
    let team = ownTeam()
    if let team {
      // The caller must be JAI's client (`jai-wake`, the identifier the app's --deep signature gives it) signed by this daemon's own
      // team; NSXPCListener checks it before the delegate is asked.
      listener.setConnectionCodeSigningRequirement(
        "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\" and identifier \"jai-wake\"")
    }
    let delegate = Listener(accepting: team != nil)
    listener.delegate = delegate
    listener.resume()
    let idle = DispatchSource.makeTimerSource(queue: activity)
    idle.schedule(deadline: .now() + 5, repeating: 5)
    idle.setEventHandler {
      if Date().timeIntervalSince(lastActivity) > 30 { exit(0) }
    }
    idle.resume()
    RunLoop.main.run()
  }
}
