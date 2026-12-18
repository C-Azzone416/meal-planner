// Renders page 1 of a SYNTHETIC fixture PDF to a PNG with the built-in PDFKit, for visual verification only.
// Usage: render <input.pdf> <new output.png>   (refuses an existing output; no other file is touched)
import Foundation
import PDFKit
import AppKit

guard CommandLine.arguments.count == 3 else { FileHandle.standardError.write("usage: render in.pdf out.png\n".data(using: .utf8)!); exit(2) }
let out = CommandLine.arguments[2]
if FileManager.default.fileExists(atPath: out) { FileHandle.standardError.write("refusing: output exists\n".data(using: .utf8)!); exit(3) }
guard let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])), !doc.isLocked, let page = doc.page(at: 0) else { exit(4) }
let img = page.thumbnail(of: CGSize(width: 900, height: 1165), for: .mediaBox)
guard let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) else { exit(5) }
FileManager.default.createFile(atPath: out, contents: png, attributes: [.posixPermissions: 0o600])
print("ok")
