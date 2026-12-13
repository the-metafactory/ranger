import CryptoKit
import Darwin
import Foundation

enum Failure: Error {
    case invalidRequest, staleCapacity, unsafePath, invalidManifest, digestMismatch, invalidArchive, cleanup
}

private func canonical(_ path: String) throws {
    guard path.hasPrefix("/"), !path.utf8.contains(0), let resolved = realpath(path, nil) else {
        throw Failure.unsafePath
    }
    defer { free(resolved) }
    guard String(cString: resolved).utf8.elementsEqual(path.utf8) else { throw Failure.unsafePath }
}

func privateDirectory(_ path: String) throws {
    try canonical(path)
    var info = stat()
    guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw Failure.unsafePath }
}

struct SocketIdentity: Equatable {
    private let device: dev_t
    private let inode: ino_t

    init(_ path: String) throws {
        try canonical(path)
        try privateDirectory(URL(fileURLWithPath: path).deletingLastPathComponent().path)
        var info = stat()
        guard path.utf8.count < 104, lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFSOCK,
              info.st_nlink == 1, info.st_uid == getuid() else { throw Failure.unsafePath }
        device = info.st_dev
        inode = info.st_ino
    }

    func check(_ path: String) throws {
        guard try Self(path) == self else { throw Failure.unsafePath }
    }
}

func openInput(_ path: String, privateFile: Bool = false) throws -> FileHandle {
    try canonical(path)
    let fd = open(path, O_RDONLY | O_NOFOLLOW_ANY | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { throw Failure.unsafePath }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
          info.st_nlink == 1, info.st_size > 0, info.st_mode & (privateFile ? 0o077 : 0o022) == 0
    else { throw Failure.unsafePath }
    return file
}

private func readBounded(_ handle: FileHandle) throws -> Data {
    var data = Data()
    while let part = try handle.read(upToCount: 65537 - data.count), !part.isEmpty {
        data.append(part)
        guard data.count <= 65536 else { throw Failure.invalidRequest }
    }
    return data
}

func decode<T: Decodable>(_ type: T.Type, from handle: FileHandle) throws -> T {
    try JSONDecoder().decode(type, from: readBounded(handle))
}

enum LaunchMode: Equatable {
    case synthetic, supervised(String), offline
}

private func hexDigest(_ hash: SHA256.Digest) -> String {
    hash.map { String(format: "%02x", $0) }.joined()
}

struct RunInput: Decodable {
    let workDir, proxySocket, program, image: String
    let timeoutMs: Int
    let validUntil: Int64
    var deadlineMs: Int64?

    func budgetMs(mode: LaunchMode, nowMs: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) throws -> Int {
        switch mode {
        case .offline:
            throw Failure.invalidRequest
        case .synthetic:
            guard deadlineMs == nil, (1...600_000).contains(timeoutMs) else { throw Failure.invalidRequest }
            return timeoutMs
        case .supervised:
            guard let deadlineMs, (1...7_200_000).contains(timeoutMs) else { throw Failure.invalidRequest }
            let (remaining, overflow) = deadlineMs.subtractingReportingOverflow(nowMs)
            guard !overflow, (1...7_200_000).contains(remaining) else { throw Failure.invalidRequest }
            return min(timeoutMs, Int(remaining))
        }
    }

    func requireFresh(nowMs: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) throws {
        let (remaining, overflow) = validUntil.subtractingReportingOverflow(nowMs)
        guard !overflow, (1...30_000).contains(remaining) else { throw Failure.staleCapacity }
    }

    func validate(mode: LaunchMode = .synthetic) throws -> SocketIdentity {
        try requireFresh()
        _ = try budgetMs(mode: mode)
        guard !program.isEmpty, !program.utf8.contains(0) else {
            throw Failure.invalidRequest
        }
        try privateDirectory(workDir)
        guard try FileManager.default.contentsOfDirectory(atPath: workDir).isEmpty else { throw Failure.unsafePath }
        return try SocketIdentity(proxySocket)
    }
}

struct Artifact: Decodable {
    let path, sha256: String

    func openSource() throws -> FileHandle {
        guard sha256.wholeMatch(of: /[a-f0-9]{64}/) != nil else { throw Failure.invalidManifest }
        return try openInput(path)
    }

    func copyVerified(to destination: URL) throws {
        let input = try openSource()
        let fd = open(destination.path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW_ANY, 0o600)
        guard fd >= 0 else { throw Failure.unsafePath }
        let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var hash = SHA256()
        while let chunk = try input.read(upToCount: 1024 * 1024), !chunk.isEmpty {
            hash.update(data: chunk)
            try output.write(contentsOf: chunk)
        }
        try output.close()
        guard hexDigest(hash.finalize()) == sha256 else {
            throw Failure.digestMismatch
        }
    }
}

struct Manifest: Decodable {
    let version: Int
    let image: String
    let kernel, initArchive, workerArchive: Artifact
    var supervised: Bool?

    func checkMetadata() throws {
        for artifact in [kernel, initArchive, workerArchive] {
            try artifact.openSource().close()
        }
    }

    static func load(path: String, image: String, mode: LaunchMode = .synthetic) throws -> Manifest {
        try privateDirectory(URL(fileURLWithPath: path).deletingLastPathComponent().path)
        let bytes = try readBounded(openInput(path, privateFile: true))
        if case .supervised(let pin) = mode {
            guard hexDigest(SHA256.hash(data: bytes)) == pin else { throw Failure.digestMismatch }
        }
        let manifest = try JSONDecoder().decode(Self.self, from: bytes)
        switch mode {
        case .synthetic:
            guard manifest.supervised != true else { throw Failure.invalidManifest }
        case .supervised:
            guard manifest.supervised == true else { throw Failure.invalidManifest }
        case .offline: break
        }
        guard manifest.version == 1, manifest.image == image,
              image.wholeMatch(of: /[a-z0-9][a-z0-9.\/_:\-]*@sha256:[a-f0-9]{64}/) != nil
        else { throw Failure.invalidManifest }
        return manifest
    }
}
