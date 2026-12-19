import Capacitor
import Foundation
import Network
import SafariServices
import Security

// The phone's native half on iPhone: a streamed URLSession fetch, a one-shot HTTP listener on 127.0.0.1 (the sign-in redirect), the
// in-app Safari view and the Keychain. Nothing here logs a URL, a header or a value.
@objc(JaiNativePlugin)
public class JaiNativePlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDataDelegate, SFSafariViewControllerDelegate {
    public let identifier = "JaiNativePlugin"
    public let jsName = "JaiNative"
    public let pluginMethods: [CAPPluginMethod] = [
        "fetchStart", "fetchCancel", "listen", "respond", "stopListening", "openBrowser", "closeBrowser",
        "secretSet", "secretGet", "secretDelete", "flags", "log",
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // MARK: fetch

    private let queue: OperationQueue = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        return queue
    }()
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 300
        return URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    }()
    // Touched only on `queue`, which is also the session's delegate queue.
    private var ids: [Int: String] = [:]
    private var tasks: [String: URLSessionDataTask] = [:]
    private var strict: Set<Int> = []

    @objc func fetchStart(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let text = call.getString("url"), let url = URL(string: text),
              ["http", "https"].contains(url.scheme ?? "") else {
            return call.reject("bad request")
        }
        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"
        for (name, value) in call.getObject("headers") ?? [:] {
            if let value = value as? String { request.setValue(value, forHTTPHeaderField: name) }
        }
        request.httpBody = call.getString("body")?.data(using: .utf8)
        let noRedirect = call.getBool("strict") ?? false
        queue.addOperation {
            let task = self.session.dataTask(with: request)
            self.ids[task.taskIdentifier] = id
            self.tasks[id] = task
            if noRedirect { self.strict.insert(task.taskIdentifier) }
            task.resume()
        }
        call.resolve()
    }

    @objc func fetchCancel(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        queue.addOperation { self.tasks[id]?.cancel() }
        call.resolve()
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(strict.contains(task.taskIdentifier) ? nil : request)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                           completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let http = response as? HTTPURLResponse
        var headers: [String: String] = [:]
        for (name, value) in http?.allHeaderFields ?? [:] { headers["\(name)"] = "\(value)" }
        emit(dataTask, ["kind": "response", "status": http?.statusCode ?? 200, "headers": headers])
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        emit(dataTask, ["kind": "chunk", "data": data.base64EncodedString()])
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        // A fetch the page cancelled ends quietly: nobody is reading it.
        let cancelled = (error as NSError?)?.code == NSURLErrorCancelled
        if !cancelled {
            emit(task, error.map { ["kind": "error", "message": $0.localizedDescription] } ?? ["kind": "end"])
        }
        strict.remove(task.taskIdentifier)
        if let id = ids.removeValue(forKey: task.taskIdentifier) { tasks[id] = nil }
    }

    private func emit(_ task: URLSessionTask, _ event: [String: Any]) {
        guard let id = ids[task.taskIdentifier] else { return }
        var event = event
        event["id"] = id
        notifyListeners("http", data: event)
    }

    // MARK: loopback listener

    private let net = DispatchQueue(label: "app.jai.loopback")
    private var listeners: [String: NWListener] = [:]
    private var waiting: [String: NWConnection] = [:]

    @objc func listen(_ call: CAPPluginCall) {
        let server = UUID().uuidString
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        do {
            let listener = try NWListener(using: parameters)
            var answered = false
            listener.newConnectionHandler = { [weak self] connection in
                guard let self else { return }
                connection.start(queue: self.net)
                self.read(connection, server: server, buffer: Data())
            }
            listener.stateUpdateHandler = { state in
                guard !answered else { return }
                switch state {
                case .ready:
                    answered = true
                    call.resolve(["server": server, "port": Int(listener.port?.rawValue ?? 0)])
                case .failed(let error):
                    answered = true
                    call.reject(error.localizedDescription)
                default:
                    break
                }
            }
            net.async {
                self.listeners[server] = listener
                listener.start(queue: self.net)
            }
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    private func read(_ connection: NWConnection, server: String, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            if buffer.range(of: Data("\r\n\r\n".utf8)) != nil {
                let first = String(decoding: buffer, as: UTF8.self).components(separatedBy: "\r\n")[0]
                let parts = first.split(separator: " ")
                guard parts.count >= 2 else { return connection.cancel() }
                let request = UUID().uuidString
                self.waiting[request] = connection
                self.notifyListeners("loopback", data: ["server": server, "request": request, "method": String(parts[0]), "url": String(parts[1])])
            } else if isComplete || error != nil || buffer.count > 65536 {
                connection.cancel()
            } else {
                self.read(connection, server: server, buffer: buffer)
            }
        }
    }

    @objc func respond(_ call: CAPPluginCall) {
        let request = call.getString("request") ?? ""
        let status = call.getInt("status") ?? 200
        let type = call.getString("type") ?? "text/plain"
        let body = Data((call.getString("body") ?? "").utf8)
        net.async {
            guard let connection = self.waiting.removeValue(forKey: request) else { return }
            var reply = Data("HTTP/1.1 \(status) OK\r\nContent-Type: \(type); charset=utf-8\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8)
            reply.append(body)
            connection.send(content: reply, contentContext: .finalMessage, isComplete: true,
                            completion: .contentProcessed { _ in connection.cancel() })
        }
        call.resolve()
    }

    @objc func stopListening(_ call: CAPPluginCall) {
        let server = call.getString("server") ?? ""
        net.async { self.listeners.removeValue(forKey: server)?.cancel() }
        call.resolve()
    }

    // MARK: in-app Safari view (the app stays in front, so the listener stays alive)

    private var safari: SFSafariViewController?

    @objc func openBrowser(_ call: CAPPluginCall) {
        guard let url = URL(string: call.getString("url") ?? ""), ["http", "https"].contains(url.scheme ?? "") else {
            return call.reject("bad address")
        }
        DispatchQueue.main.async {
            let show = {
                let view = SFSafariViewController(url: url)
                view.delegate = self
                view.modalPresentationStyle = .pageSheet
                view.isModalInPresentation = true
                self.safari = view
                self.bridge?.viewController?.present(view, animated: true) { call.resolve() }
            }
            if let old = self.safari {
                self.safari = nil
                old.dismiss(animated: false, completion: show)
            } else {
                show()
            }
        }
    }

    @objc func closeBrowser(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let view = self.safari else { return call.resolve() }
            self.safari = nil
            view.dismiss(animated: true) { call.resolve() }
        }
    }

    public func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
        safari = nil
        notifyListeners("browserClosed", data: [:])
    }

    // MARK: Keychain

    private func item(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "app.jai",
            kSecAttrAccount as String: name,
        ]
    }

    @objc func secretSet(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), let value = call.getString("value") else { return call.reject("bad item") }
        let data = Data(value.utf8)
        var status = SecItemUpdate(item(name) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var add = item(name)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        status == errSecSuccess ? call.resolve() : call.reject("Keychain write failed (\(status))")
    }

    @objc func secretGet(_ call: CAPPluginCall) {
        var query = item(call.getString("name") ?? "")
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecSuccess, let data = found as? Data { return call.resolve(["value": String(decoding: data, as: UTF8.self)]) }
        status == errSecItemNotFound ? call.resolve() : call.reject("Keychain read failed (\(status))")
    }

    @objc func secretDelete(_ call: CAPPluginCall) {
        let status = SecItemDelete(item(call.getString("name") ?? "") as CFDictionary)
        status == errSecSuccess || status == errSecItemNotFound ? call.resolve() : call.reject("Keychain delete failed (\(status))")
    }

    // MARK: launch arguments and the self-test log

    @objc func flags(_ call: CAPPluginCall) {
        // The self-test erases its own data: it is honoured only in a debug build.
        #if DEBUG
        call.resolve(["selftest": UserDefaults.standard.string(forKey: "selftest") ?? ""])
        #else
        call.resolve(["selftest": ""])
        #endif
    }

    @objc func log(_ call: CAPPluginCall) {
        NSLog("JaiSelfTest %@", call.getString("text") ?? "")
        call.resolve()
    }
}
