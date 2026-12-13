import Containerization
import ContainerizationArchive
import ContainerizationOCI
import Foundation

struct GuestOutput: Containerization.Writer {
    let stderr: Bool

    static func log(_ data: Data) throws -> Data {
        var line = Data("guest ".utf8)
        line.append(try JSONEncoder().encode(String(decoding: data, as: UTF8.self)))
        line.append(10)
        return line
    }

    func write(_ data: Data) throws {
        if stderr {
            try FileHandle.standardError.write(contentsOf: Self.log(data))
        } else {
            try FileHandle.standardOutput.write(contentsOf: data)
        }
    }

    func close() throws {}
}

enum OfflineCheck: String {
    case manifest = "--check-manifest"
    case archives = "--check"
    case disks = "--check-disks"

    var timeoutSeconds: UInt32 { self == .disks ? 300 : 90 }
}

struct Invocation {
    let mode: LaunchMode
    let path: String
    let check: OfflineCheck?
    let image: String?

    init(_ args: [String]) throws {
        if args.count == 1 {
            (mode, path, check, image) = (.synthetic, args[0], nil, nil)
        } else if args.count == 3, let action = OfflineCheck(rawValue: args[0]) {
            (mode, path, check, image) = (action == .manifest ? .synthetic : .offline, args[1], action, args[2])
        } else if (args.count == 3 && args[0] == "--supervised") ||
                    (args.count == 4 && args[0] == "--check-supervised") {
            guard args[2].wholeMatch(of: /[a-f0-9]{64}/) != nil else { throw Failure.invalidRequest }
            mode = .supervised(args[2])
            path = args[1]
            check = args.count == 4 ? .manifest : nil
            image = args.count == 4 ? args[3] : nil
        } else { throw Failure.invalidRequest }
        guard path.hasPrefix("/") else { throw Failure.unsafePath }
    }
}

struct DiskTiming: Encodable {
    let importMs, initMs, rootMs, elapsedMs: Int64

    init(start: ContinuousClock.Instant, imported: ContinuousClock.Instant, initialized: ContinuousClock.Instant,
         formatted: ContinuousClock.Instant, finished: ContinuousClock.Instant) {
        func milliseconds(_ from: ContinuousClock.Instant, _ to: ContinuousClock.Instant) -> Int64 {
            let duration = from.duration(to: to).components
            return duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000
        }
        importMs = milliseconds(start, imported)
        initMs = milliseconds(imported, initialized)
        rootMs = milliseconds(initialized, formatted)
        elapsedMs = milliseconds(start, finished)
    }
}

private struct Disks {
    let initFS, root: Containerization.Mount
    let initialized: ContinuousClock.Instant
}

private struct Images {
    let kernel: Kernel
    let boot: Containerization.Image
    let worker: Containerization.Image
    static let arm = Platform(arch: "arm64", os: "linux", variant: "v8")

    init(_ pins: Manifest, scratch: URL) async throws {
        let store = try ImageStore(path: scratch.appendingPathComponent("store"))
        func load(_ artifact: Artifact, _ name: String, digest: String? = nil) async throws -> Containerization.Image {
            let archive = scratch.appendingPathComponent(name + ".tar")
            try artifact.copyVerified(to: archive)
            let layout = scratch.appendingPathComponent(name)
            let reader = try ArchiveReader(file: archive)
            guard try reader.extractContents(to: layout).isEmpty else { throw Failure.invalidArchive }
            if let digest {
                let index = try decode(Index.self, from: openInput(layout.appendingPathComponent("index.json").path))
                guard index.manifests.count == 1, index.manifests.first?.digest == digest else {
                    throw Failure.digestMismatch
                }
            }
            let images = try await store.load(from: layout)
            guard images.count == 1, let image = images.first else { throw Failure.invalidArchive }
            let config = try await image.config(for: Self.arm)
            guard config.os == "linux", config.architecture == "arm64" else { throw Failure.invalidArchive }
            return image
        }
        let kernelFile = scratch.appendingPathComponent("kernel")
        try pins.kernel.copyVerified(to: kernelFile)
        kernel = Kernel(path: kernelFile, platform: .linuxArm)
        boot = try await load(pins.initArchive, "init")
        guard boot.reference == "ghcr.io/apple/containerization/vminit:0.54.0" else { throw Failure.invalidArchive }
        worker = try await load(pins.workerArchive, "worker", digest: String(pins.image.suffix(71)))
    }

    func prepareDisks(scratch: URL) async throws -> Disks {
        let initFS = try await InitImage(image: boot).initBlock(at: scratch.appendingPathComponent("init.ext4"), for: .linuxArm)
        let initialized = ContinuousClock.now
        var root = try await EXT4Unpacker(capacityInBytes: 4 * 1024 * 1024 * 1024).unpack(
            worker, for: Self.arm, at: scratch.appendingPathComponent("root.ext4"))
        root.options = ["ro"]
        return Disks(initFS: initFS, root: root, initialized: initialized)
    }

    func container(name: String, disks: Disks, input: RunInput) throws -> LinuxContainer {
        let vmm = VZVirtualMachineManager(kernel: kernel, initialFilesystem: disks.initFS)
        let memory: UInt64 = 1536 * 1024 * 1024
        let vm = VMResources(cpus: 3, memoryInBytes: memory + VMResources.guestMemoryOverhead)
        return try LinuxContainer(name, rootfs: disks.root, vmm: vmm, vm: vm) { config in
            config.cpus = 2
            config.memoryInBytes = memory
            config.interfaces = []
            config.unified = ["pids.max": "256", "memory.swap.max": "0"]
            config.mounts.append(.share(source: input.workDir, destination: "/work", options: ["nosuid", "nodev"]))
            config.mounts.append(.any(type: "tmpfs", source: "tmpfs", destination: "/tmp",
                                      options: ["nosuid", "nodev", "size=67108864", "mode=1777"]))
            config.sockets = [.init(source: URL(fileURLWithPath: input.proxySocket),
                                    destination: URL(fileURLWithPath: "/run/ranger-egress.sock"),
                                    permissions: .init(rawValue: 0o666), direction: .into)]
            config.process.user = .init(uid: 10001, gid: 10001)
            config.process.capabilities = .init(capabilities: [])
            config.process.noNewPrivileges = true
            config.process.rlimits = [.init(kind: .numberOfProcesses, limit: 256)]
            config.process.arguments = ["/usr/local/bin/bun", "--config=/dev/null", "--no-env-file", "-e", input.program]
            config.process.workingDirectory = "/work"
            config.process.environmentVariables = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"]
            config.process.stdout = GuestOutput(stderr: false)
            config.process.stderr = GuestOutput(stderr: true)
        }
    }
}

@main
struct Probe {
    static func main() async {
        umask(0o077)
        do {
            if let code = try await execute() {
                try FileHandle.standardError.write(contentsOf: Data("\nRANGER_APPLE_STOPPED\n".utf8))
                exit(code)
            }
        } catch {
            let reason = (error as? Failure).map { String(describing: $0) } ?? "operation failed"
            FileHandle.standardError.write(Data("Apple probe: \(reason)\n".utf8))
            exit(1)
        }
    }

    static func execute() async throws -> Int32? {
        let start = ContinuousClock.now
        let invocation = try Invocation(Array(CommandLine.arguments.dropFirst()))
        let path = invocation.path
        let mode = invocation.mode
        let check = invocation.check
        alarm(check?.timeoutSeconds ?? 90)
        let pins: Manifest
        let request: (RunInput, SocketIdentity, ContinuousClock.Instant)?
        if let image = invocation.image {
            pins = try Manifest.load(path: path, image: image, mode: mode)
            if check == .manifest {
                try pins.checkMetadata()
                return nil
            }
            request = nil
        } else {
            let input = try decode(RunInput.self, from: .standardInput)
            let proxy = try input.validate(mode: mode)
            let budget = try input.budgetMs(mode: mode)
            alarm(UInt32((budget + 999) / 1000) + 5)
            pins = try Manifest.load(path: path, image: input.image, mode: mode)
            request = (input, proxy, start.advanced(by: .milliseconds(budget)))
        }

        let name = "ranger-" + UUID().uuidString.lowercased()
        let scratch = URL(fileURLWithPath: path).deletingLastPathComponent().appendingPathComponent(name)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let result: Int32?
        var diskCheck: (imported: ContinuousClock.Instant, initialized: ContinuousClock.Instant, formatted: ContinuousClock.Instant)?
        do {
            let images = try await Images(pins, scratch: scratch)
            if let check {
                if check == .disks {
                    let imported = ContinuousClock.now
                    let disks = try await images.prepareDisks(scratch: scratch)
                    diskCheck = (imported, disks.initialized, .now)
                }
                result = nil
            } else if let (input, proxy, deadline) = request {
                try input.requireFresh()
                guard ContinuousClock.now < deadline else { throw Failure.invalidRequest }
                let disks = try await images.prepareDisks(scratch: scratch)
                let guest = try images.container(name: name, disks: disks, input: input)
                result = try await run(guest, input: input, mode: mode, proxy: proxy, deadline: deadline)
            } else { throw Failure.invalidRequest }
        } catch {
            try FileManager.default.removeItem(at: scratch)
            throw error
        }
        try FileManager.default.removeItem(at: scratch)
        if let diskCheck {
            let timing = DiskTiming(start: start, imported: diskCheck.imported, initialized: diskCheck.initialized,
                                    formatted: diskCheck.formatted, finished: .now)
            var report = try JSONEncoder().encode(timing)
            report.append(10)
            try FileHandle.standardOutput.write(contentsOf: report)
        }
        return result
    }

    static func run(_ guest: LinuxContainer, input: RunInput, mode: LaunchMode, proxy: SocketIdentity, deadline: ContinuousClock.Instant) async throws -> Int32 {
        func checkLaunch() throws {
            guard try input.validate(mode: mode) == proxy, ContinuousClock.now < deadline else { throw Failure.invalidRequest }
            try input.requireFresh()
        }
        try checkLaunch()
        try await guest.create()
        let result: Int32
        do {
            try checkLaunch()
            try await guest.start()
            let seconds = ContinuousClock.now.duration(to: deadline).components.seconds
            guard seconds > 0 else { throw Failure.invalidRequest }
            result = try await guest.wait(timeoutInSeconds: seconds).exitCode
        } catch {
            try await guest.stop()
            try proxy.check(input.proxySocket)
            throw error
        }
        try await guest.stop()
        try proxy.check(input.proxySocket)
        guard (0...255).contains(result) else { throw Failure.cleanup }
        guard ContinuousClock.now < deadline else { throw Failure.invalidRequest }
        return result
    }
}
