// Reads Apple Reminders through EventKit for JAI (docs/reminders-plan.md): one command, one JSON object on stdout, then exit.
//
//   status          whether macOS lets JAI read Reminders
//   request         asks macOS for it, waits for the answer, and says what it is
//   list [--done]   the lists and their open reminders; with --done also those finished in the last 90 days
//
// It only reads. macOS grants Reminders as full access only, so what keeps JAI from changing one is that this file has no call that
// saves or removes anything (reminders-helper.test.mjs holds it to that).
import EventKit
import Foundation

nonisolated(unsafe) let store = EKEventStore()

func emit(_ value: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{\"type\":\"error\"}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(0)
}

func access() -> String {
  switch EKEventStore.authorizationStatus(for: .reminder) {
  case .notDetermined: return "notDetermined"
  case .restricted: return "restricted"
  case .fullAccess: return "fullAccess"
  default: return "denied"
  }
}

/// The day a reminder is due, in the Mac's zone, or "" for none. A time with its own zone is moved to the Mac's first; a date alone,
/// or a time without a zone, is the day as written.
func dueDay(_ due: DateComponents?) -> String {
  guard let due, var year = due.year, var month = due.month, var day = due.day else { return "" }
  if due.hour != nil, let zone = due.timeZone {
    var written = Calendar(identifier: .gregorian)
    written.timeZone = zone
    if let instant = written.date(from: due) {
      var here = Calendar(identifier: .gregorian)
      here.timeZone = TimeZone.current
      let moved = here.dateComponents([.year, .month, .day], from: instant)
      year = moved.year ?? year
      month = moved.month ?? month
      day = moved.day ?? day
    }
  }
  return String(format: "%04d-%02d-%02d", year, month, day)
}

func fetch(_ predicate: NSPredicate) async -> [EKReminder]? {
  await withCheckedContinuation { continuation in
    _ = store.fetchReminders(matching: predicate) { continuation.resume(returning: $0) }
  }
}

func row(_ reminder: EKReminder) -> [String: Any] {
  [
    "id": reminder.calendarItemIdentifier,
    "list": reminder.calendar?.calendarIdentifier ?? "",
    "title": reminder.title ?? "",
    "notes": reminder.notes ?? "",
    "due": dueDay(reminder.dueDateComponents),
    "done": reminder.isCompleted,
    "repeats": reminder.hasRecurrenceRules,
  ]
}

let arguments = Array(CommandLine.arguments.dropFirst())
switch arguments.first {
case "status":
  emit(["type": "status", "status": access()])
case "request":
  _ = try? await store.requestFullAccessToReminders()
  emit(["type": "status", "status": access()])
case "list":
  guard access() == "fullAccess" else { emit(["type": "status", "status": access()]) }
  let lists = store.calendars(for: .reminder).map { list -> [String: Any] in
    [
      "id": list.calendarIdentifier,
      "name": list.title,
      "account": list.source?.sourceType == .local ? "On My Mac" : list.source?.title ?? "",
    ]
  }
  var predicates = [
    store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
  ]
  if arguments.contains("--done") {
    let since = Calendar.current.date(byAdding: .day, value: -90, to: Date())
    predicates.append(
      store.predicateForCompletedReminders(withCompletionDateStarting: since, ending: nil, calendars: nil))
  }
  var reminders: [[String: Any]] = []
  for predicate in predicates {
    guard let found = await fetch(predicate) else {
      emit(["type": "error", "message": "Reminders didn’t answer."])
    }
    reminders.append(contentsOf: found.map(row))
  }
  emit(["type": "list", "lists": lists, "reminders": reminders])
default:
  emit(["type": "error", "message": "Unknown command."])
}
