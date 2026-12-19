import Foundation
import NaturalLanguage

// One JSON array of strings in, one JSON array out with {language, vector} (or null) per string; no network calls.
// The sentence model for a language loads once per run, however many texts share it.
struct VectorEntry: Encodable {
    let language: String
    let vector: [Double]
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let texts = try? JSONDecoder().decode([String].self, from: input) else {
    print("null")
    exit(0)
}
var models: [NLLanguage: NLEmbedding?] = [:]
func model(for language: NLLanguage) -> NLEmbedding? {
    if let known = models[language] { return known }
    let loaded = NLEmbedding.sentenceEmbedding(for: language)
    models[language] = .some(loaded)
    return loaded
}
let vectors: [VectorEntry?] = texts.map { text in
    guard let language = NLLanguageRecognizer.dominantLanguage(for: text),
          let embedding = model(for: language),
          let vector = embedding.vector(for: text) else { return nil }
    return VectorEntry(language: language.rawValue, vector: vector)
}
guard let data = try? JSONEncoder().encode(vectors) else {
    print("null")
    exit(0)
}
FileHandle.standardOutput.write(data)
