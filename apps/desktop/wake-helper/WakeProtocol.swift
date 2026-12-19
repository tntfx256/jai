import Foundation

// What JAI's wake client (client.swift, `jai-wake`) asks the root daemon (daemon.swift, `jai-wake-helper`) over XPC. The Objective-C name
// is fixed so the two programs, compiled as separate modules, agree on it.

/** The Mach service the daemon listens on and the launchd label (io.tntfx.jai.wake.plist). */
let wakeServiceName = "io.tntfx.jai.wake"
/** The name JAI's power events are scheduled under: the daemon cancels only these. */
let wakeEventOwner = "io.tntfx.jai.wake"
/** The plist in Contents/Library/LaunchDaemons that SMAppService registers. */
let wakePlistName = "io.tntfx.jai.wake.plist"
/** At most this many wakes are scheduled at once, each within this many days. */
let wakeLimit = 64
let wakeHorizonDays = 366.0

@objc(JAIWakeProtocol) protocol JAIWakeProtocol {
  /** Replaces every wake JAI scheduled with these times (ISO 8601). Replies with how many it scheduled, or an error sentence. */
  func setWakes(_ times: [String], reply: @escaping (Int, String?) -> Void)
  /** JAI's scheduled wakes, as ISO 8601 times. */
  func listWakes(reply: @escaping ([String]) -> Void)
}

func parseISOTime(_ text: String) -> Date? {
  let plain = ISO8601DateFormatter()
  if let date = plain.date(from: text) { return date }
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return fractional.date(from: text)
}

func isoTime(_ date: Date) -> String { ISO8601DateFormatter().string(from: date) }
