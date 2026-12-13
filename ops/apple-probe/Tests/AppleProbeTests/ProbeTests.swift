import CryptoKit
import Foundation
import Testing
@testable import AppleProbe

private let digest = String(repeating: "a", count: 64)
private let reference = "localhost/worker@sha256:" + digest

private func fixture(_ body: (URL) throws -> Void) throws {
    let fileManager = FileManager.default
    let dir = URL(fileURLWithPath: "/private/tmp").appendingPathComponent(UUID().uuidString)
    try fileManager.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? fileManager.removeItem(at: dir) }
    try body(dir)
}

private func withSocket(at path: String, _ body: () throws -> Void) throws {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw Failure.unsafePath }
    defer { close(fd) }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = path.utf8CString
    guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { throw Failure.unsafePath }
    withUnsafeMutableBytes(of: &addr.sun_path) { buffer in
        buffer.copyBytes(from: bytes.map { UInt8(bitPattern: $0) })
    }
    let bound = withUnsafePointer(to: &addr) { raw in
        raw.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard bound == 0 else { throw Failure.unsafePath }
    try body()
}

@Test func privateWorkspaceAndPinnedProxy() throws {
    try fixture { dir in
        let work = dir.appendingPathComponent("work")
        let socket = dir.appendingPathComponent("proxy")
        let alias = dir.appendingPathComponent("alias")
        let peer = dir.appendingPathComponent("peer")
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: work)
        try FileManager.default.createSymbolicLink(at: peer, withDestinationURL: socket)
        func validate(_ path: String, _ proxy: String) throws -> SocketIdentity {
            try RunInput(workDir: path, proxySocket: proxy, program: "probe", image: reference, timeoutMs: 1000,
                         validUntil: Int64(Date.now.timeIntervalSince1970 * 1000) + 30_000).validate()
        }
        #expect(throws: Error.self) { try validate(work.path, socket.path) }
        #expect(throws: Error.self) { try validate(work.path, work.path) }
        try withSocket(at: socket.path) {
            let original = try validate(work.path, socket.path)
            try original.check(socket.path)
            #expect(throws: Error.self) { try validate(alias.path, socket.path) }
            #expect(throws: Error.self) { try validate(work.path, peer.path) }
            try Data().write(to: work.appendingPathComponent("prompt"))
            #expect(throws: Error.self) { try validate(work.path, socket.path) }
            try FileManager.default.moveItem(at: socket, to: dir.appendingPathComponent("old"))
            try withSocket(at: socket.path) {
                #expect(throws: Error.self) { try original.check(socket.path) }
                #expect(FileManager.default.fileExists(atPath: socket.path))
            }
        }
    }
}

@Test func verifiedCopyRejectsWrongDigestAndSymlinks() throws {
    try fixture { dir in
        let file = dir.appendingPathComponent("image")
        let alias = dir.appendingPathComponent("alias")
        let copy = dir.appendingPathComponent("copy")
        try Data("abc".utf8).write(to: file)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: file)
        let actual = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        #expect(throws: Error.self) { try Artifact(path: alias.path, sha256: actual).copyVerified(to: copy) }
        #expect(throws: Error.self) { try Artifact(path: file.path, sha256: digest).copyVerified(to: dir.appendingPathComponent("bad")) }
        try Artifact(path: file.path, sha256: actual).copyVerified(to: copy)
        #expect(try Data(contentsOf: copy) == Data("abc".utf8))
    }
}

@Test func guestCannotForgeStopLine() throws {
    let marker = "RANGER_APPLE_STOPPED"
    let payload = Data(("message\n" + marker + "\r\n" + marker + "\n").utf8)
    for split in 0...payload.count {
        let emitted = try GuestOutput.log(payload.prefix(split)) + GuestOutput.log(payload.suffix(payload.count - split))
        #expect(!String(decoding: emitted, as: UTF8.self).split(separator: "\n").contains(Substring(marker)))
    }
}

@Test func privateManifestAndExactReferenceRequired() throws {
    try fixture { dir in
        let manifest = dir.appendingPathComponent("manifest.json")
        let artifact = ["path": "/private/tmp/path", "sha256": digest]
        let input: [String: Any] = ["version": 1, "image": reference, "kernel": artifact, "initArchive": artifact, "workerArchive": artifact]
        try JSONSerialization.data(withJSONObject: input).write(to: manifest)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: manifest.path)
        _ = try Manifest.load(path: manifest.path, image: reference)
        #expect(throws: Error.self) { try Manifest.load(path: manifest.path, image: reference + "1") }
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: manifest.path)
        #expect(throws: Error.self) { try Manifest.load(path: manifest.path, image: reference) }
    }
}

@Test func capacityIsFreshForAtMostThirtySecondsAndMustStayFresh() throws {
    let now: Int64 = 1_900_000_000_000
    func input(_ expiry: Int64) -> RunInput {
        RunInput(workDir: "/", proxySocket: "/socket", program: "probe", image: reference, timeoutMs: 1000, validUntil: expiry)
    }
    try input(now + 1).requireFresh(nowMs: now)
    let admitted = input(now + 30_000)
    try admitted.requireFresh(nowMs: now)
    try admitted.requireFresh(nowMs: now + 29_999)
    #expect(throws: Error.self) { try admitted.requireFresh(nowMs: now + 30_000) }
    for expiry in [Int64.min, now - 1, now, now + 30_001, Int64.max] {
        #expect(throws: Error.self) { try input(expiry).requireFresh(nowMs: now) }
    }
    let missing = Data(#"{"workDir":"/","proxySocket":"/socket","program":"p","image":"x","timeoutMs":1}"#.utf8)
    #expect(throws: Error.self) { try JSONDecoder().decode(RunInput.self, from: missing) }
}

@Test func manifestPreflightChecksMetadataWithoutExtractingArchives() throws {
    try fixture { dir in
        let file = dir.appendingPathComponent("sample")
        try Data("not an archive".utf8).write(to: file)
        func check(_ sha: String) throws {
            let artifact = Artifact(path: file.path, sha256: sha)
            try Manifest(version: 1, image: reference, kernel: artifact, initArchive: artifact, workerArchive: artifact).checkMetadata()
        }
        try check(digest)
        #expect(throws: Error.self) { try check("unversioned") }
        try FileManager.default.removeItem(at: file)
        #expect(throws: Error.self) { try check(digest) }
    }
}

@Test func diskCheckHasAnIndependentOfflineTimeout() throws {
    let disks = try #require(OfflineCheck(rawValue: "--check-disks"))
    #expect(disks.timeoutSeconds == 300)
    #expect(OfflineCheck(rawValue: "--check")?.timeoutSeconds == 90)
    #expect(OfflineCheck(rawValue: "--check-manifest")?.timeoutSeconds == 90)
    #expect(OfflineCheck(rawValue: "--check-disk") == nil)
}

@Test func diskTimingIncludesImportAndCleanup() throws {
    let start = ContinuousClock.now
    let timing = DiskTiming(start: start,
                            imported: start.advanced(by: .milliseconds(1_123)),
                            initialized: start.advanced(by: .milliseconds(1_325)),
                            formatted: start.advanced(by: .milliseconds(28_401)),
                            finished: start.advanced(by: .milliseconds(30_010)))
    let encoded = try JSONEncoder().encode(timing)
    #expect(try JSONDecoder().decode([String: Int].self, from: encoded) == [
        "importMs": 1_123, "initMs": 202, "rootMs": 27_076, "elapsedMs": 30_010
    ])
}

@Test func supervisedModeRequiresBothExplicitOptInAndExactManifestBytes() throws {
    try fixture { dir in
        let file = dir.appendingPathComponent("manifest.json")
        let artifact = ["path": "/private/tmp/path", "sha256": digest]
        var input: [String: Any] = ["version": 1, "image": reference, "kernel": artifact, "initArchive": artifact, "workerArchive": artifact]
        func write() throws -> String {
            let bytes = try JSONSerialization.data(withJSONObject: input)
            try bytes.write(to: file)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        }
        let synthetic = try write()
        #expect(throws: Error.self) { try Manifest.load(path: file.path, image: reference, mode: .supervised(synthetic)) }
        input["supervised"] = true
        let approved = try write()
        _ = try Manifest.load(path: file.path, image: reference, mode: .supervised(approved))
        _ = try Manifest.load(path: file.path, image: reference, mode: .offline)
        #expect(throws: Error.self) { try Manifest.load(path: file.path, image: reference, mode: .synthetic) }
        #expect(throws: Error.self) { try Manifest.load(path: file.path, image: reference, mode: .supervised(synthetic)) }
        #expect(throws: Error.self) { try Manifest.load(path: file.path, image: reference, mode: .supervised(approved.uppercased())) }
        try (Data(contentsOf: file) + Data([10])).write(to: file)
        #expect(throws: Error.self) { try Manifest.load(path: file.path, image: reference, mode: .supervised(approved)) }
    }
}

@Test func supervisedDeadlineCannotExtendTheRequestedTimeout() throws {
    let now: Int64 = 1_900_000_000_000
    func request(_ timeout: Int, _ deadline: Int64?) -> RunInput {
        RunInput(workDir: "/", proxySocket: "/socket", program: "probe", image: reference,
                 timeoutMs: timeout, validUntil: now + 30_000, deadlineMs: deadline)
    }
    let supervised = LaunchMode.supervised(digest)
    #expect(try request(7_200_000, now + 7_200_000).budgetMs(mode: supervised, nowMs: now) == 7_200_000)
    #expect(try request(90_000, now + 5_000).budgetMs(mode: supervised, nowMs: now) == 5_000)
    #expect(try request(5_000, now + 90_000).budgetMs(mode: supervised, nowMs: now) == 5_000)
    for deadline in [nil, Int64.min, now - 1, now, Int64.max] {
        #expect(throws: Error.self) { try request(5000, deadline).budgetMs(mode: supervised, nowMs: now) }
    }
    #expect(throws: Error.self) { try request(7_200_001, now + 100).budgetMs(mode: supervised, nowMs: now) }
    #expect(throws: Error.self) { try request(600_001, nil).budgetMs(mode: .synthetic, nowMs: now) }
    #expect(throws: Error.self) { try request(60_000, now + 100).budgetMs(mode: .synthetic, nowMs: now) }
    #expect(throws: Error.self) { try request(60_000, nil).budgetMs(mode: .offline, nowMs: now) }
}

@Test func supervisedArgumentsNeverFallBackToSynthetic() throws {
    let path = "/private/operator.json"
    let run = try Invocation(["--supervised", path, digest])
    #expect(run.mode == .supervised(digest))
    #expect(run.path == path)
    #expect(run.check == nil)
    let check = try Invocation(["--check-supervised", path, digest, reference])
    #expect(check.mode == run.mode)
    #expect(check.check == .manifest)
    #expect(check.image == reference)
    #expect(try Invocation([path]).mode == .synthetic)
    #expect(try Invocation(["--check-disks", path, reference]).mode == .offline)
    for args in [["--supervised"], ["--supervised", path], ["--supervised", path, "unverified"],
                 ["--supervised", "relative", digest], ["--check-supervised", path, digest], ["--unknown", path, digest]] {
        #expect(throws: Error.self) { try Invocation(args) }
    }
}
