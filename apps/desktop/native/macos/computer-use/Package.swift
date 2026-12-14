// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "ThreadlinesComputerUse",
  platforms: [
    .macOS(.v14),
  ],
  products: [
    .executable(
      name: "threadlines-computer-use",
      targets: ["ThreadlinesComputerUse"]
    ),
  ],
  targets: [
    .executableTarget(
      name: "ThreadlinesComputerUse",
      linkerSettings: [
        .linkedFramework("AppKit"),
        .linkedFramework("ApplicationServices"),
        .linkedFramework("CoreGraphics"),
        .linkedFramework("ScreenCaptureKit"),
        .linkedFramework("Vision"),
      ]
    ),
    .testTarget(
      name: "ThreadlinesComputerUseTests",
      dependencies: ["ThreadlinesComputerUse"]
    ),
  ]
)
