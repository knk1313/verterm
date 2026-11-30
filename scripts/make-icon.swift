// Makes the app icon files from assets/icon-source.jpeg (macOS only):
//
//   assets/icon.png        1024 px, for Linux (electrobun.config.ts)
//   assets/icon-256.png    256 px, for Windows (its PNG to ICO conversion takes no more)
//   assets/icon.iconset/   every size macOS wants, turned into .icns by the build
//
// The source is a dark rounded square on a dark background. The square is scaled onto the
// macOS icon grid (824 px of a 1024 px canvas, 100 px in from each edge) and
// everything outside it is made transparent, so the Dock shows the shape
// rather than a black square.
//
// Usage: swift scripts/make-icon.swift   (from the repository root)
// A new source with its square elsewhere needs SHAPE_* below measured again.

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let SOURCE = "assets/icon-source.jpeg"
let OUT_PNG = "assets/icon.png"
let OUT_WIN = "assets/icon-256.png"
let OUT_SET = "assets/icon.iconset"

// The rounded square in the 1024 px source (measured): from 163 px, 698 px wide, corner radius about 155 px.
let SHAPE_ORIGIN = 163.0
let SHAPE_SIZE = 698.0
let SHAPE_RADIUS = 155.0

let CANVAS = 1024.0
let GRID_SIZE = 824.0
let GRID_INSET = 100.0

func fail(_ message: String) -> Never {
	FileHandle.standardError.write("make-icon: \(message)\n".data(using: .utf8)!)
	exit(1)
}

func context(_ size: Int) -> CGContext {
	guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fail("no drawing context") }
	ctx.interpolationQuality = .high
	return ctx
}

func write(_ image: CGImage, to path: String) {
	guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("cannot write \(path)") }
	CGImageDestinationAddImage(dest, image, nil)
	if !CGImageDestinationFinalize(dest) { fail("cannot write \(path)") }
}

guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: SOURCE) as CFURL, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fail("cannot read \(SOURCE)") }
if image.width != 1024 || image.height != 1024 { fail("\(SOURCE) is \(image.width)x\(image.height), not 1024x1024: measure SHAPE_* again") }

// The full-size icon: the square on the grid, transparent outside (clipped a hair inside its edge, so no black fringe).
let scale = GRID_SIZE / SHAPE_SIZE
let full = context(Int(CANVAS))
let radius = SHAPE_RADIUS * scale
full.addPath(CGPath(roundedRect: CGRect(x: GRID_INSET + 1, y: GRID_INSET + 1, width: GRID_SIZE - 2, height: GRID_SIZE - 2), cornerWidth: radius - 1, cornerHeight: radius - 1, transform: nil))
full.clip()
let offset = GRID_INSET - SHAPE_ORIGIN * scale
full.draw(image, in: CGRect(x: offset, y: offset, width: Double(image.width) * scale, height: Double(image.height) * scale))
guard let icon = full.makeImage() else { fail("drawing failed") }
write(icon, to: OUT_PNG)

// The .iconset: 16, 32, 128, 256 and 512 points, each at 1x and 2x.
try? FileManager.default.removeItem(atPath: OUT_SET)
try FileManager.default.createDirectory(atPath: OUT_SET, withIntermediateDirectories: true)
for points in [16, 32, 128, 256, 512] {
	for (factor, suffix) in [(1, ""), (2, "@2x")] {
		let pixels = points * factor
		let small = context(pixels)
		small.draw(icon, in: CGRect(x: 0, y: 0, width: pixels, height: pixels))
		guard let resized = small.makeImage() else { fail("resizing failed") }
		write(resized, to: "\(OUT_SET)/icon_\(points)x\(points)\(suffix).png")
	}
}
// Windows: Hutch turns a PNG into an ICO only up to 256 px ("PngTooLarge" above that).
let win = context(256)
win.draw(icon, in: CGRect(x: 0, y: 0, width: 256, height: 256))
guard let winIcon = win.makeImage() else { fail("resizing failed") }
write(winIcon, to: OUT_WIN)
print("make-icon: wrote \(OUT_PNG), \(OUT_WIN) and \(OUT_SET)")
