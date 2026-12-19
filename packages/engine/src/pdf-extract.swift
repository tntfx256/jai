import Foundation
import PDFKit

struct PdfExtractOutput: Encodable {
    let pageCount: Int?
    let text: String?
    let invalid: Bool?
    let locked: Bool?
}

func emitAndExit(_ output: PdfExtractOutput, _ code: Int32) -> Never {
    if let data = try? JSONEncoder().encode(output) {
        FileHandle.standardOutput.write(data)
    }
    exit(code)
}

guard CommandLine.arguments.count >= 2 else {
    emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: nil, locked: nil), 1)
}

let path = CommandLine.arguments[1]
let hasRange = CommandLine.arguments.count >= 3
var requestedStart = 1
var requestedEnd = 0

if hasRange {
    guard let start = Int(CommandLine.arguments[2]), start >= 1 else {
        emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: nil, locked: nil), 1)
    }
    let end: Int
    if CommandLine.arguments.count >= 4 {
        guard let parsedEnd = Int(CommandLine.arguments[3]), parsedEnd >= start else {
            emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: nil, locked: nil), 1)
        }
        end = parsedEnd
    } else {
        end = start
    }
    requestedStart = start
    requestedEnd = end
}

guard let document = PDFDocument(url: URL(fileURLWithPath: path)) else {
    emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: true, locked: nil), 2)
}

if document.isLocked {
    emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: nil, locked: true), 3)
}

let maxChars = 200_000
let pageCount = document.pageCount
var chunks: [String] = []
var totalChars = 0

if hasRange {
    if pageCount > 0 && requestedStart <= pageCount {
        let clampedEnd = min(requestedEnd, pageCount)
        for pageNumber in requestedStart...clampedEnd {
            if totalChars >= maxChars { break }
            let rawPageText = document.page(at: pageNumber - 1)?.string ?? ""
            let formatted = rawPageText.isEmpty ? "--- Page \(pageNumber) ---" : "--- Page \(pageNumber) ---\n\(rawPageText)"
            let remaining = maxChars - totalChars
            if formatted.count <= remaining {
                chunks.append(formatted)
                totalChars += formatted.count
                if totalChars < maxChars { totalChars += 1 }
            } else {
                chunks.append(String(formatted.prefix(remaining)))
                totalChars = maxChars
            }
        }
    }
} else {
    for index in 0..<pageCount {
        if totalChars >= maxChars { break }
        guard let pageText = document.page(at: index)?.string, !pageText.isEmpty else { continue }
        let remaining = maxChars - totalChars
        if pageText.count <= remaining {
            chunks.append(pageText)
            totalChars += pageText.count
            if totalChars < maxChars { totalChars += 1 } // separator allowance
        } else {
            chunks.append(String(pageText.prefix(remaining)))
            totalChars = maxChars
        }
    }
}

var combined = chunks.joined(separator: "\n")
if combined.count > maxChars {
    combined = String(combined.prefix(maxChars))
}

guard let data = try? JSONEncoder().encode(PdfExtractOutput(pageCount: pageCount, text: combined, invalid: nil, locked: nil)) else {
    emitAndExit(PdfExtractOutput(pageCount: nil, text: nil, invalid: nil, locked: nil), 1)
}
FileHandle.standardOutput.write(data)
