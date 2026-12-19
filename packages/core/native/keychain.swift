import Foundation
import Security

struct Request: Decodable {
    let action: String
    let service: String
    let account: String
    let value: String?
}
struct Reply: Encodable { let value: String? }
func fail() -> Never { FileHandle.standardError.write(Data("Protected key storage unavailable.\n".utf8)); exit(1) }
let data = FileHandle.standardInput.readDataToEndOfFile()
guard data.count <= 4096, let request = try? JSONDecoder().decode(Request.self, from: data), request.service.hasPrefix("io.jai.core."), ["openrouter", "orcarouter"].contains(request.account) else { fail() }
let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: request.service, kSecAttrAccount as String: request.account]
var value: String? = nil
switch request.action {
case "get":
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &result)
    if status == errSecSuccess { guard let bytes = result as? Data, let decoded = String(data: bytes, encoding: .utf8) else { fail() }; value = decoded }
    else if status != errSecItemNotFound { fail() }
case "set":
    guard let text = request.value, text.utf8.count <= 1024 else { fail() }
    let attributes = [kSecValueData as String: Data(text.utf8)]
    var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound { var insert = query; insert[kSecValueData as String] = Data(text.utf8); status = SecItemAdd(insert as CFDictionary, nil) }
    guard status == errSecSuccess else { fail() }
case "delete":
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { fail() }
default: fail()
}
guard let reply = try? JSONEncoder().encode(Reply(value: value)) else { fail() }
FileHandle.standardOutput.write(reply)
