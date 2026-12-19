import Foundation
import ServiceManagement

// `jai-wake`: the program JAI runs (apps/desktop/src/mac-wake.ts) to register its wake daemon with SMAppService, read its state, open
// System Settings at Login Items, and ask the daemon to replace JAI's wakes. It lives in JAI.app/Contents/MacOS, so its main bundle is
// JAI's, which is what SMAppService registers the daemon for. Every command prints one JSON object; a failure also exits 1.
//
//   jai-wake status | register | unregister | settings | list | set <ISO 8601 time>...

func emit(_ object: [String: Any], failed: Bool = false) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(failed ? 1 : 0)
}

func fail(_ sentence: String, _ extra: [String: Any] = [:]) -> Never {
  emit(extra.merging(["error": sentence]) { $1 }, failed: true)
}

let service = SMAppService.daemon(plistName: wakePlistName)

func statusWord() -> String {
  switch service.status {
  case .notRegistered: return "not-registered"
  case .enabled: return "enabled"
  case .requiresApproval: return "requires-approval"
  case .notFound: return "not-found"
  @unknown default: return "not-found"
  }
}

/** Calls the daemon and waits up to 10 s for its reply. */
func callDaemon<T>(_ body: (JAIWakeProtocol, @escaping (T) -> Void) -> Void) -> T {
  let connection = NSXPCConnection(machServiceName: wakeServiceName, options: .privileged)
  connection.remoteObjectInterface = NSXPCInterface(with: JAIWakeProtocol.self)
  connection.resume()
  let done = DispatchSemaphore(value: 0)
  var answer: T?
  var problem: String?
  let proxy = connection.remoteObjectProxyWithErrorHandler { error in
    problem = "The wake helper refused the connection or isn't running (\((error as NSError).code))."
    done.signal()
  }
  guard let daemon = proxy as? JAIWakeProtocol else { fail("The wake helper's interface doesn't match.") }
  body(daemon) { value in
    answer = value
    done.signal()
  }
  if done.wait(timeout: .now() + 10) == .timedOut {
    connection.invalidate()
    fail("The wake helper didn't answer in 10 seconds.", ["status": statusWord()])
  }
  connection.invalidate()
  if let answer { return answer }
  fail(problem ?? "The wake helper didn't answer.", ["status": statusWord()])
}

@main
struct WakeClient {
  static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    guard Bundle.main.bundleIdentifier == "io.tntfx.jai.desktop" else {
      fail("jai-wake runs only from inside JAI.app.", ["status": "not-found"])
    }
    switch args.first ?? "status" {
    case "status":
      emit(["status": statusWord()])
    case "register":
      do {
        try service.register()
      } catch {
        // A first registration is refused until an admin allows it in System Settings; the daemon is then registered and waits.
        let status = statusWord()
        if status != "requires-approval" && status != "enabled" {
          fail("macOS didn't register the wake helper: \(error.localizedDescription)", ["status": status])
        }
      }
      emit(["status": statusWord()])
    case "unregister":
      do { try service.unregister() } catch {
        fail("macOS didn't remove the wake helper: \(error.localizedDescription)", ["status": statusWord()])
      }
      emit(["status": statusWord()])
    case "settings":
      SMAppService.openSystemSettingsLoginItems()
      emit(["ok": true])
    case "list":
      let times: [String] = callDaemon { daemon, reply in daemon.listWakes(reply: reply) }
      emit(["wakes": times])
    case "set":
      let times = Array(args.dropFirst())
      for text in times where parseISOTime(text) == nil { fail("\"\(text.prefix(40))\" is not a time.") }
      let (count, problem): (Int, String?) = callDaemon { daemon, reply in
        daemon.setWakes(times) { count, problem in reply((count, problem)) }
      }
      if let problem { fail(problem, ["scheduled": count]) }
      emit(["scheduled": count])
    default:
      fail("Unknown command. Use status, register, unregister, settings, list or set.")
    }
  }
}
