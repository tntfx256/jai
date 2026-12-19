// Dictation helper: turns 16 kHz mono 16-bit PCM on stdin into text with Apple's on-device SpeechAnalyzer.
// It never opens the microphone; JAI's window captures audio and main pipes it here.
//
// Usage:
//   speech-helper check <locale>     one JSON line: {"type":"ok"} | {"type":"asset-needed"} | {"type":"unsupported"} | {"type":"unavailable"}
//   speech-helper install <locale>   downloads the locale's model, with {"type":"progress","fraction":0…1} lines while it runs, then
//                                    {"type":"installed"} or {"type":"error"}
//   speech-helper listen <locale>    reads PCM until stdin closes; writes JSON lines:
//                                    {"type":"ready"}, {"type":"text","final":…,"partial":…} (the whole text so far), {"type":"done"}
//                                    or {"type":"asset-needed"} / {"type":"unsupported"} / {"type":"error","message":…}
// Exit codes: 0 done, 1 error, 2 bad arguments, 3 asset needed or unsupported locale, 4 this macOS has no SpeechAnalyzer.
import AVFoundation
import Foundation
import Speech

let output = FileHandle.standardOutput
let outputLock = NSLock()

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    outputLock.lock()
    output.write(data)
    output.write(Data([0x0A]))
    outputLock.unlock()
}

func finish(_ code: Int32) -> Never {
    exit(code)
}

let arguments = CommandLine.arguments
guard arguments.count >= 3, ["check", "install", "listen"].contains(arguments[1]) else {
    emit(["type": "error", "message": "usage: speech-helper check|install|listen <locale>"])
    finish(2)
}
let mode = arguments[1]
let localeId = arguments[2]

/// Appends `next` to `base` with one space between words, unless one side already has it.
func joined(_ base: String, _ next: String) -> String {
    if base.isEmpty { return next }
    if next.isEmpty { return base }
    if base.last!.isWhitespace || next.first!.isWhitespace { return base + next }
    return base + " " + next
}

@available(macOS 26.0, *)
func makeTranscriber(_ locale: Locale) -> DictationTranscriber {
    DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
}

@available(macOS 26.0, *)
func resolveLocale() async -> Locale? {
    await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: localeId))
}

@available(macOS 26.0, *)
func run() async -> Int32 {
    guard let locale = await resolveLocale() else {
        emit(["type": "unsupported"])
        return 3
    }
    let transcriber = makeTranscriber(locale)
    switch mode {
    case "check":
        do {
            let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber])
            emit(["type": request == nil ? "ok" : "asset-needed"])
            return request == nil ? 0 : 3
        } catch {
            emit(["type": "error", "message": String(describing: error)])
            return 1
        }
    case "install":
        do {
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                // The download's share done, twice a second, for the composer's progress bar.
                let reporter = Task {
                    while !Task.isCancelled {
                        emit(["type": "progress", "fraction": request.progress.fractionCompleted])
                        try? await Task.sleep(nanoseconds: 500_000_000)
                    }
                }
                defer { reporter.cancel() }
                try await request.downloadAndInstall()
            }
            emit(["type": "installed"])
            return 0
        } catch {
            emit(["type": "error", "message": String(describing: error)])
            return 1
        }
    default:
        return await listen(transcriber)
    }
}

@available(macOS 26.0, *)
func listen(_ transcriber: DictationTranscriber) async -> Int32 {
    do {
        if try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) != nil {
            emit(["type": "asset-needed"])
            return 3
        }
    } catch {
        emit(["type": "error", "message": String(describing: error)])
        return 1
    }
    guard
        let inputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
        let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]),
        let converter = AVAudioConverter(from: inputFormat, to: analyzerFormat)
    else {
        emit(["type": "error", "message": "no audio format the analyzer accepts"])
        return 1
    }

    let (inputs, continuation) = AsyncStream<AnalyzerInput>.makeStream()

    // Reads stdin on its own thread, so the analyzer's tasks are never blocked by it.
    let reader = Thread {
        var pending = Data()
        while true {
            let chunk = FileHandle.standardInput.availableData
            if chunk.isEmpty { break }
            pending.append(chunk)
            let usable = pending.count - pending.count % 2
            if usable == 0 { continue }
            let frames = AVAudioFrameCount(usable / 2)
            guard let source = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: frames) else { continue }
            source.frameLength = frames
            pending.withUnsafeBytes { raw in
                if let base = raw.baseAddress, let target = source.int16ChannelData?[0] {
                    memcpy(target, base, usable)
                }
            }
            pending.removeFirst(usable)
            let ratio = analyzerFormat.sampleRate / inputFormat.sampleRate
            let capacity = AVAudioFrameCount(Double(frames) * ratio) + 32
            guard let converted = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) else { continue }
            var supplied = false
            var conversionError: NSError?
            converter.convert(to: converted, error: &conversionError) { _, status in
                if supplied {
                    status.pointee = .noDataNow
                    return nil
                }
                supplied = true
                status.pointee = .haveData
                return source
            }
            if conversionError == nil && converted.frameLength > 0 {
                continuation.yield(AnalyzerInput(buffer: converted))
            }
        }
        continuation.finish()
    }

    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let results = Task { () -> Int32 in
        var finalText = ""
        do {
            for try await result in transcriber.results {
                let text = String(result.text.characters)
                if result.isFinal {
                    finalText = joined(finalText, text.trimmingCharacters(in: .whitespaces))
                    emit(["type": "text", "final": finalText, "partial": ""])
                } else {
                    emit(["type": "text", "final": finalText, "partial": text.trimmingCharacters(in: .whitespaces)])
                }
            }
            return 0
        } catch {
            emit(["type": "error", "message": String(describing: error)])
            return 1
        }
    }

    do {
        try await analyzer.start(inputSequence: inputs)
        emit(["type": "ready"])
        reader.start()
        // Waits for stdin to close, then for the analyzer to finish the audio it has.
        try await analyzer.finalizeAndFinishThroughEndOfInput()
    } catch {
        emit(["type": "error", "message": String(describing: error)])
        await analyzer.cancelAndFinishNow()
        return 1
    }
    let status = await results.value
    if status == 0 { emit(["type": "done"]) }
    return status
}

if #available(macOS 26.0, *) {
    Task {
        let code = await run()
        finish(code)
    }
    dispatchMain()
} else {
    emit(["type": "unavailable"])
    finish(4)
}
