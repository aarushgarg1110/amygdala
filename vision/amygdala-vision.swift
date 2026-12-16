// amygdala's local macOS Vision + PDFKit helper, built by `npm run add-vision`.
// Reads images/PDFs on stdin only (no temp files written to disk) and prints JSON on stdout:
//
//   amygdala-vision available
//   amygdala-vision ocr          image bytes on stdin -> JSON lines + word bounding boxes
//   amygdala-vision redact       JSON { image, boxes } on stdin -> JSON { data } (PNG base64)
//   amygdala-vision pdf-text     PDF bytes on stdin -> JSON { pages, extractedPages, truncated, text }
import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers
import Vision

let MAX_INPUT_BYTES = 32 * 1024 * 1024
let MAX_PDF_PAGES = 100
let MAX_PDF_TEXT_CHARS = 200_000
let REDACT_PAD_PX: CGFloat = 4.0

enum Exit: Int32 {
    case ok = 0
    case badInput = 1
    case failed = 2
}

func finish(_ code: Exit, _ message: String? = nil) -> Never {
    if let message { FileHandle.standardError.write(Data((message + "\n").utf8)) }
    exit(code.rawValue)
}

func readStdinBounded() -> Data {
    var data = Data()
    while true {
        let chunk = FileHandle.standardInput.readData(ofLength: 65_536)
        if chunk.isEmpty { break }
        if data.count + chunk.count > MAX_INPUT_BYTES {
            finish(.badInput, "input exceeds \(MAX_INPUT_BYTES) bytes")
        }
        data.append(chunk)
    }
    return data
}

func writeJSON<T: Encodable>(_ value: T) -> Never {
    let encoder = JSONEncoder()
    guard let out = try? encoder.encode(value) else {
        finish(.failed, "cannot encode JSON response")
    }
    FileHandle.standardOutput.write(out)
    FileHandle.standardOutput.write(Data("\n".utf8))
    finish(.ok)
}

func decodeCGImage(_ data: Data) -> CGImage {
    guard !data.isEmpty,
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
        finish(.badInput, "input is not a readable image")
    }
    return image
}

struct WordBox: Encodable {
    let start: Int
    let end: Int
    let box: [Double]
}

struct LineObservation: Encodable {
    let text: String
    let box: [Double]
    let words: [WordBox]
}

struct OcrResponse: Encodable {
    let width: Int
    let height: Int
    let lines: [LineObservation]
}

func rectArray(_ r: CGRect) -> [Double] {
    [Double(r.origin.x), Double(r.origin.y), Double(r.size.width), Double(r.size.height)]
}

func runOcr() -> Never {
    let data = readStdinBounded()
    let image = decodeCGImage(data)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    // Preserve compound IDs and symbols literally instead of autocorrecting them to English words.
    request.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        finish(.failed, "OCR failed: \(error.localizedDescription)")
    }
    var lines: [LineObservation] = []
    for observation in request.results ?? [] {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let text = candidate.string
        let lineBox = rectArray(observation.boundingBox)
        var words: [WordBox] = []
        var idx = text.startIndex
        while idx < text.endIndex {
            while idx < text.endIndex && text[idx].isWhitespace {
                idx = text.index(after: idx)
            }
            if idx >= text.endIndex { break }
            let tokenStart = idx
            while idx < text.endIndex && !text[idx].isWhitespace {
                idx = text.index(after: idx)
            }
            let tokenEnd = idx
            if let rectObs = try? candidate.boundingBox(for: tokenStart..<tokenEnd) {
                let startU16 = text.utf16.distance(from: text.utf16.startIndex, to: tokenStart)
                let endU16 = text.utf16.distance(from: text.utf16.startIndex, to: tokenEnd)
                words.append(WordBox(start: startU16, end: endU16, box: rectArray(rectObs.boundingBox)))
            }
        }
        lines.append(LineObservation(text: text, box: lineBox, words: words))
    }
    writeJSON(OcrResponse(width: image.width, height: image.height, lines: lines))
}

struct RedactRequest: Decodable {
    let image: String
    let boxes: [[Double]]
}

struct RedactResponse: Encodable {
    let data: String
}

func runRedact() -> Never {
    let raw = readStdinBounded()
    guard let req = try? JSONDecoder().decode(RedactRequest.self, from: raw),
          let imgBytes = Data(base64Encoded: req.image)
    else {
        finish(.badInput, "redact input must be JSON with base64 image and boxes")
    }
    let image = decodeCGImage(imgBytes)
    let width = image.width
    let height = image.height
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else {
        finish(.failed, "cannot allocate CGContext for redaction")
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
    let wF = CGFloat(width)
    let hF = CGFloat(height)
    for box in req.boxes {
        guard box.count == 4 else { finish(.badInput, "each box must have 4 numbers [x, y, w, h]") }
        // Vision normalized coordinates share CGContext's bottom-left origin.
        let x0 = max(0, CGFloat(box[0]) * wF - REDACT_PAD_PX)
        let y0 = max(0, CGFloat(box[1]) * hF - REDACT_PAD_PX)
        let x1 = min(wF, CGFloat(box[0] + box[2]) * wF + REDACT_PAD_PX)
        let y1 = min(hF, CGFloat(box[1] + box[3]) * hF + REDACT_PAD_PX)
        if x1 > x0 && y1 > y0 {
            ctx.fill(CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0))
        }
    }
    guard let outImage = ctx.makeImage(),
          let outData = CFDataCreateMutable(nil, 0),
          let dest = CGImageDestinationCreateWithData(
              outData, UTType.png.identifier as CFString, 1, nil)
    else {
        finish(.failed, "cannot encode redacted PNG")
    }
    CGImageDestinationAddImage(dest, outImage, nil)
    guard CGImageDestinationFinalize(dest) else {
        finish(.failed, "cannot finalize redacted PNG")
    }
    let pngData = outData as Data
    writeJSON(RedactResponse(data: pngData.base64EncodedString()))
}

struct PdfTextResponse: Encodable {
    let pages: Int
    let extractedPages: Int
    let truncated: Bool
    let text: String
}

func runPdfText() -> Never {
    let data = readStdinBounded()
    guard !data.isEmpty, let doc = PDFDocument(data: data) else {
        finish(.badInput, "input is not a readable PDF")
    }
    let totalPages = doc.pageCount
    let limitPages = min(totalPages, MAX_PDF_PAGES)
    var parts: [String] = []
    var totalChars = 0
    var extractedPages = 0
    var truncated = totalPages > MAX_PDF_PAGES
    for idx in 0..<limitPages {
        let raw = doc.page(at: idx)?.string ?? ""
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        let block = "==Page \(idx + 1)==\n\(trimmed)"
        if totalChars + block.count > MAX_PDF_TEXT_CHARS {
            let remaining = max(0, MAX_PDF_TEXT_CHARS - totalChars)
            if remaining > 0 {
                parts.append(String(block.prefix(remaining)))
                extractedPages += 1
            }
            truncated = true
            break
        }
        parts.append(block)
        totalChars += block.count
        extractedPages += 1
    }
    writeJSON(
        PdfTextResponse(
            pages: totalPages,
            extractedPages: extractedPages,
            truncated: truncated,
            text: parts.joined(separator: "\n\n")))
}

let args = CommandLine.arguments
switch (args.count > 1 ? args[1] : "", args.count) {
case ("available", 2):
    print("available")
    finish(.ok)
case ("ocr", 2):
    runOcr()
case ("redact", 2):
    runRedact()
case ("pdf-text", 2):
    runPdfText()
default:
    finish(.badInput, "usage: amygdala-vision available | ocr | redact | pdf-text")
}
