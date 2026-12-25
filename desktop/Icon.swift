// Draws the original Quorum icon: separate voices closing into one ring.
// Usage: swift Icon.swift <output.iconset>
import AppKit

let output = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

func draw(_ pixels: Int) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let unit = CGFloat(pixels) / 1024
    let plate = NSRect(x: 100 * unit, y: 100 * unit, width: 824 * unit, height: 824 * unit)
    let rounded = NSBezierPath(roundedRect: plate, xRadius: 186 * unit, yRadius: 186 * unit)
    NSGradient(
        starting: NSColor(srgbRed: 0.09, green: 0.34, blue: 0.37, alpha: 1),
        ending: NSColor(srgbRed: 0.05, green: 0.17, blue: 0.24, alpha: 1)
    )!.draw(in: rounded, angle: -90)

    let centre = NSPoint(x: 512 * unit, y: 512 * unit)
    let colours = [
        NSColor(srgbRed: 0.96, green: 0.78, blue: 0.42, alpha: 1),
        NSColor(srgbRed: 0.55, green: 0.86, blue: 0.78, alpha: 1),
        NSColor(srgbRed: 0.93, green: 0.95, blue: 0.94, alpha: 1),
    ]
    for (index, colour) in colours.enumerated() {
        let start = CGFloat(90 + index * 120) + 14
        let arc = NSBezierPath()
        arc.appendArc(withCenter: centre, radius: 238 * unit, startAngle: start, endAngle: start + 92)
        arc.lineWidth = 92 * unit
        arc.lineCapStyle = .round
        colour.setStroke()
        arc.stroke()
    }
    NSColor(srgbRed: 0.93, green: 0.95, blue: 0.94, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: 448 * unit, y: 448 * unit, width: 128 * unit, height: 128 * unit)).fill()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for size in [16, 32, 128, 256, 512] {
    try draw(size).write(to: output.appendingPathComponent("icon_\(size)x\(size).png"))
    try draw(size * 2).write(to: output.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
