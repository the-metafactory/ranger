// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "RangerAppleProbe",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "ranger-apple-probe", targets: ["AppleProbe"])],
    dependencies: [
        .package(url: "https://github.com/apple/containerization.git", revision: "baf212e5a8e432e539beee325050aa26443a154d")
    ],
    targets: [
        .executableTarget(name: "AppleProbe", dependencies: [
            .product(name: "Containerization", package: "containerization"),
            .product(name: "ContainerizationOCI", package: "containerization"),
            .product(name: "ContainerizationArchive", package: "containerization")
        ]),
        .testTarget(name: "AppleProbeTests", dependencies: ["AppleProbe"])
    ]
)
